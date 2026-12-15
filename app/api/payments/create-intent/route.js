import { NextResponse } from 'next/server';
import { getStripe, createPaymentIntent } from '@/lib/stripe';
import { randomUUID } from 'crypto';
import { requireAuth, UNAUTHORIZED } from '@/lib/api-auth';
import { createServerClient } from '@/lib/supabase-server';
import { getShippingPrice } from '@/lib/shipping-rates';
import { getPriceQuote } from '@/lib/shipmondo/client';
import { calcServiceFee } from '@/lib/pricing';
import { finalizePurchase } from '@/app/api/webhooks/stripe/route';
import { resolveCallerInstitution, resolveInstitutionByName } from '@/lib/institution-server';

// Bundle discount: find highest applicable tier by item count
function calcBundleDiscount(itemTotal, itemCount, seller) {
  if (!seller?.bundle_discount_enabled) return 0;
  const tiers = seller.bundle_discount_tiers;
  if (!Array.isArray(tiers) || !tiers.length) return 0;
  const sorted = [...tiers].sort((a, b) => b.min_items - a.min_items);
  const tier = sorted.find(t => itemCount >= t.min_items);
  if (!tier) return 0;
  return Math.round(itemTotal * (tier.percent / 100) * 100) / 100;
}

export async function POST(req) {
  const user = await requireAuth(req);
  if (!user) return UNAUTHORIZED();

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Ugyldig forespørgsel' }, { status: 400 });
  }
  const { groups } = body;
  // groups: [{ sellerName, sellerId, items, shippingMethod, shippingPrice, pickupPoint, note }]

  if (!Array.isArray(groups) || !groups.length) {
    return NextResponse.json({ error: 'Ingen varer valgt' }, { status: 400 });
  }

  const supa = createServerClient();

  // Køberinstitution er påkrævet. Sender klienten ikke et id, slås kalderens
  // egen institution op — ellers kunne godkendelses- og reservationstjek
  // omgås ved blot at udelade feltet.
  const BUYER_COLS = 'id, name, address, zipcode, city, email, phone, leader_email, is_approved';
  let buyerInstitutionId = body.buyerInstitutionId || null;
  if (!buyerInstitutionId) {
    buyerInstitutionId = (await resolveCallerInstitution(supa, user))?.id || null;
  }
  if (!buyerInstitutionId) {
    return NextResponse.json({ error: 'Du skal være tilknyttet en institution for at købe.' }, { status: 403 });
  }

  let buyer = null;
  {
    const { data } = await supa
      .from('institutions')
      .select(BUYER_COLS)
      .eq('id', buyerInstitutionId)
      .maybeSingle();
    buyer = data;
    if (!buyer) {
      return NextResponse.json({ error: 'Institutionen findes ikke' }, { status: 403 });
    }

    {
      const userEmail = (user.email || '').toLowerCase();
      const directMatch = [buyer.email, buyer.leader_email]
        .filter(Boolean)
        .some(e => e.toLowerCase() === userEmail);
      if (!directMatch) {
        const { data: mem } = await supa
          .from('institution_members')
          .select('id')
          .eq('institution_id', buyer.id)
          .ilike('email', userEmail)
          .maybeSingle();
        if (!mem) {
          return NextResponse.json({ error: 'Du har ikke adgang til denne institution' }, { status: 403 });
        }
      }

      // Godkendelses-gate: kun godkendte institutioner må handle.
      if (buyer.is_approved !== true) {
        return NextResponse.json({ error: 'Din institution afventer godkendelse og kan endnu ikke købe.' }, { status: 403 });
      }
    }
  }

  // Collect all listing IDs and fetch authoritative data from DB.
  const allListingIds = groups.flatMap(g => (g.items || []).map(i => i.listingId)).filter(Boolean);
  if (!allListingIds.length) {
    return NextResponse.json({ error: 'Ingen varer valgt' }, { status: 400 });
  }

  const [{ data: listings }, { data: shipOpts }] = await Promise.all([
    supa
      .from('listings')
      .select('id, title, price, emoji, category, type, user_id, institution_name, is_active, is_sold, reserved_until, reserved_for_institution_id')
      .in('id', allListingIds),
    supa
      .from('shipping_options')
      .select('listing_id, shipping_size_category, allow_shipping, allow_pickup, allow_custom')
      .in('listing_id', allListingIds),
  ]);

  const listingMap = new Map((listings || []).map(l => [l.id, l]));
  const shipOptMap = new Map((shipOpts || []).map(s => [s.listing_id, s]));

  // Build order rows + compute grand total — all prices come from the database,
  // never from the client.
  const orderGroups = [];
  let grandTotal = 0;
  let metaBidMsgId = '';
  let metaOfferId = '';
  let metaConvId = body.conversationId || '';
  let metaDelivery = '';
  let bidUsed = false;

  for (const g of groups) {
    if (!Array.isArray(g.items) || !g.items.length) {
      return NextResponse.json({ error: 'Tom varegruppe i kurven' }, { status: 400 });
    }

    let itemTotal = 0;
    const items = [];
    let sellerInstitutionName = null;
    let sellerUserId = null;

    for (const i of g.items) {
      const l = listingMap.get(i.listingId);
      if (!l) {
        return NextResponse.json({ error: 'Et opslag i kurven findes ikke længere' }, { status: 400 });
      }
      if (l.is_sold || l.is_active === false) {
        return NextResponse.json({ error: `"${l.title}" er ikke længere til salg` }, { status: 409 });
      }
      if (l.user_id && l.user_id === user.id) {
        return NextResponse.json({ error: 'Du kan ikke købe dine egne opslag' }, { status: 400 });
      }

      // Pris-kilde: et accepteret tilbud (offers) eller et accepteret bud
      // (chat_messages), ellers opslagets pris. Reservationen håndhæves.
      let itemPrice = l.price || 0;
      const fromBid = i.fromBid || i.bidMessageId;
      const offerId = i.offerId || (i.fromOffer ? body.offerId : null) || (groups.length === 1 ? body.offerId : null);

      if (offerId) {
        const { data: offer } = await supa
          .from('offers')
          .select('id, amount, status, listing_id, conversation_id, buyer_id, buyer_institution_id')
          .eq('id', offerId)
          .maybeSingle();
        if (!offer || offer.status !== 'accepted') {
          return NextResponse.json({ error: 'Tilbuddet er ikke fundet eller ikke accepteret' }, { status: 400 });
        }
        if (offer.listing_id !== l.id) {
          return NextResponse.json({ error: 'Tilbuddet hører ikke til denne vare' }, { status: 400 });
        }
        // Kun den køber, tilbuddet blev givet til, må betale det.
        const isOfferBuyer = offer.buyer_institution_id
          ? offer.buyer_institution_id === buyer.id
          : offer.buyer_id === user.id;
        if (!isOfferBuyer) {
          return NextResponse.json({ error: 'Tilbuddet tilhører en anden køber' }, { status: 403 });
        }
        // Hård reservation (beslutning 1.5): varen skal stadig være reserveret til køber.
        if (l.reserved_until && new Date(l.reserved_until).getTime() < Date.now()) {
          return NextResponse.json({ error: 'Reservationen er udløbet — tilbuddet er ikke længere gyldigt' }, { status: 409 });
        }
        if (l.reserved_for_institution_id && l.reserved_for_institution_id !== buyer.id) {
          return NextResponse.json({ error: 'Varen er reserveret til en anden køber' }, { status: 409 });
        }
        itemPrice = offer.amount || 0;
        metaOfferId = metaOfferId || offer.id;
        metaConvId = metaConvId || offer.conversation_id || '';
      } else if (fromBid && body.conversationId) {
        // Et bud gælder kun for den vare og de to parter, samtalen handler om:
        // samtalen skal handle om netop dette opslag, køberen skal være den
        // der startede den, og modparten skal være opslagets ejer. Ellers kan
        // et accepteret bud fra en vilkårlig samtale bruges som pris.
        if (bidUsed) {
          return NextResponse.json({ error: 'Et bud kan kun gælde én vare' }, { status: 400 });
        }
        bidUsed = true;
        const { data: conv } = await supa
          .from('conversations')
          .select('id, listing_id, initiator_id, initiator_institution_id, owner_id, owner_institution_id')
          .eq('id', body.conversationId)
          .maybeSingle();
        if (!conv || conv.listing_id !== l.id) {
          return NextResponse.json({ error: 'Buddet hører ikke til denne vare' }, { status: 400 });
        }
        const callerIsInitiator = conv.initiator_id === user.id
          || (conv.initiator_institution_id && conv.initiator_institution_id === buyer.id);
        if (!callerIsInitiator) {
          return NextResponse.json({ error: 'Buddet tilhører en anden køber' }, { status: 403 });
        }
        const sellerInst = await resolveInstitutionByName(supa, l.institution_name);
        const ownerIsSeller = (l.user_id && conv.owner_id === l.user_id)
          || (sellerInst?.id && conv.owner_institution_id === sellerInst.id);
        if (!ownerIsSeller) {
          return NextResponse.json({ error: 'Buddet er ikke accepteret af sælgeren' }, { status: 403 });
        }

        const { data: bidMsg } = await supa
          .from('chat_messages')
          .select('id, bid_amount, bid_status')
          .eq('conversation_id', body.conversationId)
          .eq('message_type', 'bid')
          .not('bid_amount', 'is', null)
          .eq('bid_status', 'accepted')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (!bidMsg) {
          return NextResponse.json({ error: 'Bud ikke fundet eller ikke accepteret' }, { status: 400 });
        }

        // 24-timers reservation: tjek mod checkout-beskedens oprettelsestidspunkt
        if (body.checkoutMessageId) {
          const { data: coMsg } = await supa
            .from('chat_messages')
            .select('created_at')
            .eq('id', body.checkoutMessageId)
            .eq('conversation_id', body.conversationId)
            .maybeSingle();
          if (coMsg) {
            const deadline = new Date(coMsg.created_at).getTime() + 24 * 60 * 60 * 1000;
            if (Date.now() > deadline) {
              return NextResponse.json({ error: 'Tilbuddet er udløbet. Buddet er ikke længere reserveret' }, { status: 409 });
            }
          }
        }

        itemPrice = bidMsg.bid_amount || 0;
        metaBidMsgId = metaBidMsgId || body.checkoutMessageId || bidMsg.id;
        metaConvId = metaConvId || body.conversationId;
      }

      itemTotal += itemPrice;
      sellerInstitutionName = sellerInstitutionName || l.institution_name;
      sellerUserId = sellerUserId || l.user_id;
      items.push({
        listingId: l.id,
        title: l.title,
        price: itemPrice,
        emoji: l.emoji,
        category: l.category,
        sizeCategory: shipOptMap.get(l.id)?.shipping_size_category || 'medium',
        ...(offerId ? { fromOffer: true, offerId } : fromBid ? { fromBid: true } : {}),
      });
    }

    if (!metaDelivery && g.shippingMethod) metaDelivery = g.shippingMethod === 'pickup' || g.shippingMethod === 'custom' ? g.shippingMethod : 'shipping';

    // Validate shipping method server-side
    const sizeCategory = items[0]?.sizeCategory || 'medium';
    const shippingMethod = typeof g.shippingMethod === 'string' ? g.shippingMethod : null;

    // Fetch seller institution by the listing's institution name (authoritative),
    // falling back to the name supplied by the client. Hentes før pris-quote
    // fordi vi bruger sælgers postnummer som afsender.
    const sellerName = sellerInstitutionName || g.sellerName;
    let seller = null;
    if (sellerName) {
      const { data } = await supa
        .from('institutions')
        .select('id, name, email, phone, address, zipcode, city, bank_reg_nr, bank_account_nr, bundle_discount_enabled, bundle_discount_tiers')
        .ilike('name', sellerName)
        .maybeSingle();
      seller = data;
    }

    // Autoritativ fragtpris: live quote fra Shipmondo (inkl. moms), fallback til fast tabel.
    let shippingTotal = getShippingPrice(shippingMethod, sizeCategory);
    if (shippingTotal === null) {
      return NextResponse.json({ error: 'Ugyldig leveringsmetode' }, { status: 400 });
    }
    if (shippingMethod && shippingMethod !== 'pickup' && shippingMethod !== 'custom') {
      let quoted = null;
      try {
        const carrier = shippingMethod.replace('parcel_shop_', '').replace('home_', '');
        const serviceType = shippingMethod.startsWith('parcel_shop_') ? 'parcel_shop' : 'home_delivery';
        const quote = await getPriceQuote({
          carrier,
          service_type: serviceType,
          size_category: sizeCategory,
          sender:   { name: seller?.name, address: seller?.address, zip: seller?.zipcode, city: seller?.city, email: seller?.email },
          receiver: { name: buyer?.name,  address: buyer?.address,  zip: buyer?.zipcode,  city: buyer?.city,  email: buyer?.email },
          service_point_id: g.pickupPoint?.id,
        });
        if (quote?.price_dkk > 0) quoted = Math.round(quote.price_dkk * 100) / 100;
      } catch (e) {
        console.error('[create-intent] Shipmondo quote fejlede:', e.message);
      }
      // Fail closed: hellere blokere checkout end opkræve den gamle, for-lave
      // tabelpris (systematisk tab pr. forsendelse ved Shipmondo-nedetid).
      if (quoted === null) {
        return NextResponse.json({ error: 'Kunne ikke beregne fragtpris lige nu. Prøv igen om lidt.' }, { status: 503 });
      }
      shippingTotal = quoted;
    }

    // Bundle discount (applied before service fee)
    const bundleDiscount = calcBundleDiscount(itemTotal, items.length, seller);
    const discountedItemTotal = Math.round((itemTotal - bundleDiscount) * 100) / 100;

    const serviceFee = calcServiceFee(discountedItemTotal);
    const groupTotal = Math.round((discountedItemTotal + shippingTotal + serviceFee) * 100) / 100;
    grandTotal += groupTotal;

    orderGroups.push({
      sellerName: seller?.name || sellerName,
      sellerId: sellerUserId || g.sellerId || null,
      sellerInstitutionId: seller?.id || null,
      sellerEmail: seller?.email || null,
      sellerPhone: seller?.phone || null,
      sellerAddress: seller?.address || null,
      sellerZip: seller?.zipcode || null,
      sellerCity: seller?.city || null,
      sellerBankRegNr: seller?.bank_reg_nr || null,
      sellerBankAccountNr: seller?.bank_account_nr || null,
      items,
      itemTotal,
      bundleDiscount,
      discountedItemTotal,
      shippingTotal,
      serviceFee,
      groupTotal,
      shippingMethod,
      pickupPoint: g.pickupPoint
        ? { id: g.pickupPoint.id, name: g.pickupPoint.name, address: g.pickupPoint.address }
        : null,
      note: typeof g.note === 'string' ? g.note.slice(0, 1000) : null,
    });
  }

  grandTotal = Math.round(grandTotal * 100) / 100;

  const buyerFields = {
    buyer_id: user.id,
    buyer_institution_id: buyer?.id || null,
    buyer_name: buyer?.name || null,
    buyer_email: buyer?.email || user.email || null,
    buyer_phone: buyer?.phone || null,
    buyer_address: buyer?.address || null,
    buyer_zip: buyer?.zipcode || null,
    buyer_city: buyer?.city || null,
  };
  const orderMeta = {
    buyer_id: user.id,
    buyer_institution_id: buyer?.id || '',
    buyer_name: buyer?.name || '',
    group_count: String(groups.length),
    bid_message_id: metaBidMsgId,
    offer_id: metaOfferId,
    conversation_id: metaConvId,
    delivery_method: metaDelivery,
  };

  // ── Wallet: valgfri brug af institutionens saldo ────────────────────
  // walletApplied trækkes fra grandTotal; resten betales med kort/MobilePay.
  let walletApplied = 0;
  if (body.useWallet === true && buyer?.id) {
    const { data: acct } = await supa.from('wallet_accounts').select('balance').eq('institution_id', buyer.id).maybeSingle();
    const balance = Number(acct?.balance || 0);
    if (balance > 0) {
      walletApplied = Math.min(balance, grandTotal);
      const remainder = Math.round((grandTotal - walletApplied) * 100) / 100;
      // Stripe-minimum er 2,50 kr: undgå en kort-rest under minimum ved at
      // efterlade præcis 2,50 kr til kortet, hvis saldoen ellers næsten dækker alt.
      if (remainder > 0 && remainder < 2.5) walletApplied = grandTotal - 2.5;
      walletApplied = Math.max(0, Math.round(walletApplied * 100) / 100);
    }
  }
  const remaining = Math.round((grandTotal - walletApplied) * 100) / 100;

  let stripe;
  try {
    stripe = getStripe();
  } catch (e) {
    console.error('[create-intent] Stripe-konfiguration:', e.message);
    return NextResponse.json({ error: 'Betaling er ikke tilgængelig lige nu. Kontakt support.' }, { status: 503 });
  }

  // ── Sti A: saldoen dækker hele beløbet → ingen Stripe-betaling ──────
  if (walletApplied > 0 && remaining === 0) {
    const syntheticPi = `wallet_${randomUUID()}`;
    const { data: order, error } = await supa.from('orders').insert({
      payment_intent_id: syntheticPi,
      ...buyerFields,
      grand_total: grandTotal,
      status: 'pending',
      order_groups: orderGroups,
      wallet_applied: walletApplied,
    }).select().single();
    if (error) {
      console.error('[create-intent] DB fejl (wallet-only):', error);
      return NextResponse.json({ error: 'Kunne ikke oprette ordre' }, { status: 500 });
    }
    // Træk beløbet fra saldoen (atomisk — fejler hvis saldoen er brugt et andet sted).
    const { error: debitErr } = await supa.rpc('wallet_debit', {
      _inst: buyer.id, _amount: walletApplied, _type: 'purchase_debit',
      _ref_type: 'order', _ref_id: order.id, _note: 'Køb betalt fra konto',
    });
    if (debitErr) {
      await supa.from('orders').delete().eq('id', order.id);
      return NextResponse.json({ error: 'Din saldo dækker ikke længere købet' }, { status: 400 });
    }
    // Finaliser med det samme (samme idempotente logik som Stripe-betaling).
    try {
      await finalizePurchase({ id: syntheticPi, status: 'succeeded', metadata: orderMeta }, supa);
    } catch (e) {
      console.error('[create-intent] wallet-only finalisering fejlede:', e.message);
    }
    return NextResponse.json({ walletPaid: true, orderId: order.id, grandTotal, walletApplied });
  }

  // ── Sti B: kort/MobilePay (evt. delvist dækket af saldo) ────────────
  const amountOre = Math.round(remaining * 100);
  if (!Number.isInteger(amountOre) || amountOre < 250) {
    return NextResponse.json({ error: 'Beløbet er for lavt til online betaling' }, { status: 400 });
  }

  let paymentIntent;
  try {
    paymentIntent = await createPaymentIntent(stripe, {
      amount: amountOre,
      currency: 'dkk',
      metadata: { ...orderMeta, wallet_applied: String(walletApplied) },
      description: `Bytogleg ordre: ${orderGroups.map(g => g.sellerName).join(', ')}`,
    }, '[create-intent]');
  } catch (err) {
    console.error('[create-intent] Stripe fejl:', err.message);
    return NextResponse.json({ error: 'Betalingen kunne ikke oprettes. Prøv igen' }, { status: 502 });
  }

  const { data: order, error } = await supa
    .from('orders')
    .insert({
      payment_intent_id: paymentIntent.id,
      ...buyerFields,
      grand_total: grandTotal,
      status: 'pending',
      order_groups: orderGroups,
      wallet_applied: walletApplied,
    })
    .select()
    .single();

  if (error) {
    console.error('[create-intent] DB fejl:', error);
    try { await stripe.paymentIntents.cancel(paymentIntent.id); } catch {}
    return NextResponse.json({ error: 'Kunne ikke oprette ordre' }, { status: 500 });
  }

  // Reservér saldo-andelen nu. Ved fejlet/annulleret betaling føres den tilbage
  // (stripe-webhook), og forladte pending-ordrer ryddes af cancel-unshipped-cron.
  if (walletApplied > 0) {
    const { error: debitErr } = await supa.rpc('wallet_debit', {
      _inst: buyer.id, _amount: walletApplied, _type: 'purchase_debit',
      _ref_type: 'order', _ref_id: order.id, _note: 'Køb — delvist betalt fra konto',
    });
    if (debitErr) {
      try { await stripe.paymentIntents.cancel(paymentIntent.id); } catch {}
      await supa.from('orders').delete().eq('id', order.id);
      return NextResponse.json({ error: 'Din saldo dækker ikke længere din andel af købet' }, { status: 400 });
    }
  }

  return NextResponse.json({
    clientSecret: paymentIntent.client_secret,
    orderId: order.id,
    grandTotal,
    walletApplied,
    breakdown: orderGroups.map(({ sellerBankRegNr, sellerBankAccountNr, ...rest }) => rest),
  });
}
