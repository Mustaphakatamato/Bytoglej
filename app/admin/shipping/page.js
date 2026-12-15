'use client';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/providers/AppProvider';
import { db } from '@/lib/supabase';
import { PRIMARY, GREEN_TINT, GREEN_SOFT, PAPER, PAPER2, PAPER3, INK, INK2, INK3, FONT } from '@/lib/constants';

const STATUS_STYLES = {
  pending:    { bg:'#FEF9C3', color:'#92400e', label:'Afventer' },
  booked:     { bg:'#EFF6FF', color:'#2563EB', label:'Booket' },
  printed:    { bg:'#F0FDF4', color:'#16a34a', label:'Printet' },
  in_transit: { bg:'#EFF6FF', color:'#1d4ed8', label:'I transit' },
  delivered:  { bg:'#F0FDF4', color:'#16a34a', label:'Leveret ✓' },
  failed:     { bg:'#FEF2F2', color:'#e11d48', label:'Fejlet' },
  cancelled:  { bg:'#F3F4F6', color:'#6B7280', label:'Annulleret' },
};
export default function AdminShippingPage() {
  const router = useRouter();
  const { isAdmin } = useApp();
  const [loading, setLoading] = useState(true);
  const [shipments, setShipments] = useState([]);
  const [statusFilter, setStatusFilter] = useState('all');

  useEffect(() => {
    if (isAdmin === false) { router.push('/dashboard'); return; }
    if (isAdmin) loadAll();
  }, [isAdmin]);

  async function loadAll() {
    setLoading(true);
    const s = await db.from('shipments')
      .select('id,status,carrier,service_type,size_category,tracking_number,tracking_url,cost_dkk,total_charged_to_seller_dkk,booked_at,delivered_at,seller_institution_id,buyer_institution_id,conversations(listing_title,owner_name,initiator_name)')
      .order('booked_at', { ascending: false })
      .limit(100);
    setShipments(s.data || []);
    setLoading(false);
  }

  const filteredShipments = statusFilter === 'all' ? shipments : shipments.filter(s => s.status === statusFilter);
  const totalRevenue = shipments.reduce((s, r) => s + Number(r.total_charged_to_seller_dkk || r.cost_dkk || 0), 0);

  if (loading) {
    return (
      <div style={{ minHeight:'100vh', background:PAPER, display:'flex', alignItems:'center', justifyContent:'center' }}>
        <div style={{ fontFamily:FONT, color:INK3, fontSize:15 }}>Indlæser…</div>
      </div>
    );
  }

  return (
    <div style={{ minHeight:'100vh', background:PAPER, paddingTop:80, paddingBottom:80 }}>
      <div style={{ maxWidth:1100, margin:'0 auto', padding:'0 24px' }}>

        {/* Header */}
        <div style={{ display:'flex', alignItems:'center', gap:16, marginBottom:32 }}>
          <button onClick={()=>router.push('/admin')} style={{ background:'none', border:'none', color:INK3, cursor:'pointer', fontFamily:FONT, fontSize:13, padding:'6px 0', display:'flex', alignItems:'center', gap:6 }}>
            ← Admin
          </button>
          <h1 style={{ fontFamily:FONT, fontWeight:800, fontSize:28, color:INK, letterSpacing:'-0.04em', margin:0 }}>📦 Forsendelser</h1>
        </div>

        {/* Stats */}
        <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(200px,1fr))', gap:16, marginBottom:32 }}>
          {[
            { label:'Totale forsendelser', value:shipments.length, color:PRIMARY },
            { label:'Leverede forsendelser', value:shipments.filter(s=>s.status==='delivered').length, color:'#16a34a' },
            { label:'Fragt i alt (kr.)', value:`${totalRevenue.toFixed(0)} kr.`, color:PRIMARY },
          ].map((s,i) => (
            <div key={i} style={{ background:PAPER2, borderRadius:16, padding:'18px 20px', border:'1px solid rgba(22,34,28,0.07)' }}>
              <div style={{ fontFamily:FONT, fontSize:12, color:INK3, marginBottom:6 }}>{s.label}</div>
              <div style={{ fontFamily:FONT, fontWeight:800, fontSize:24, color:s.color }}>{s.value}</div>
            </div>
          ))}
        </div>

        {/* Forsendelser */}
        <>
            <div style={{ display:'flex', gap:8, marginBottom:16, flexWrap:'wrap' }}>
              {['all','pending','booked','in_transit','delivered','failed'].map(s => (
                <button key={s} onClick={()=>setStatusFilter(s)}
                  style={{ padding:'5px 14px', borderRadius:99, border:`1.5px solid ${statusFilter===s?PRIMARY:PAPER3}`, background:statusFilter===s?GREEN_TINT:'transparent', color:statusFilter===s?PRIMARY:INK3, fontFamily:FONT, fontWeight:600, fontSize:12, cursor:'pointer' }}>
                  {s === 'all' ? 'Alle' : (STATUS_STYLES[s]?.label || s)}
                </button>
              ))}
            </div>
            <div style={{ background:'#fff', borderRadius:16, border:`1px solid ${PAPER3}`, overflow:'hidden' }}>
              <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13, fontFamily:FONT }}>
                <thead>
                  <tr style={{ borderBottom:`1px solid ${PAPER3}` }}>
                    {['Opslag','Sælger','Køber','Carrier','Størrelse','Tracking','Status','Beløb','Dato'].map(h => (
                      <th key={h} style={{ padding:'12px 16px', textAlign:'left', fontWeight:700, color:INK3, fontSize:11, textTransform:'uppercase', letterSpacing:'0.05em', whiteSpace:'nowrap' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filteredShipments.length === 0 ? (
                    <tr><td colSpan={9} style={{ padding:'32px', textAlign:'center', color:INK3 }}>Ingen forsendelser</td></tr>
                  ) : filteredShipments.map((s,i) => {
                    const st = STATUS_STYLES[s.status] || STATUS_STYLES.pending;
                    return (
                      <tr key={s.id} style={{ borderBottom:i<filteredShipments.length-1?`1px solid ${PAPER2}`:'none', background:i%2===0?'#fff':PAPER }}>
                        <td style={{ padding:'10px 16px', maxWidth:180, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{s.conversations?.listing_title || '—'}</td>
                        <td style={{ padding:'10px 16px', color:INK2 }}>{s.conversations?.owner_name || '—'}</td>
                        <td style={{ padding:'10px 16px', color:INK2 }}>{s.conversations?.initiator_name || '—'}</td>
                        <td style={{ padding:'10px 16px', color:INK3 }}>{s.carrier}</td>
                        <td style={{ padding:'10px 16px', color:INK3 }}>{s.size_category}</td>
                        <td style={{ padding:'10px 16px' }}>
                          {s.tracking_number
                            ? <a href={s.tracking_url||'#'} target="_blank" rel="noopener noreferrer" style={{ color:PRIMARY, fontWeight:600, textDecoration:'underline' }}>{s.tracking_number}</a>
                            : '—'}
                        </td>
                        <td style={{ padding:'10px 16px' }}>
                          <span style={{ background:st.bg, color:st.color, borderRadius:99, padding:'3px 10px', fontSize:11, fontWeight:700 }}>{st.label}</span>
                        </td>
                        <td style={{ padding:'10px 16px', fontWeight:700, color:INK }}>{Number(s.total_charged_to_seller_dkk||s.cost_dkk||0).toFixed(2)} kr.</td>
                        <td style={{ padding:'10px 16px', color:INK3, whiteSpace:'nowrap' }}>{(s.booked_at||'').slice(0,10)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
        </>
      </div>
    </div>
  );
}
