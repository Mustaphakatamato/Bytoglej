-- Bud-integritet på chat_messages
--
-- Problem: UPDATE-policyen "Participants update messages" lader begge parter i
-- en samtale ændre ALLE kolonner i ALLE beskeder. En køber kunne derfor:
--   1) markere sit eget bud som 'accepted' uden sælgerens accept,
--   2) sænke bid_amount på et bud, sælgeren allerede har accepteret, eller
--   3) indsætte en ny besked, der allerede står som 'accepted'
--      (INSERT-policyen tjekker kun afsender og samtale, ikke kolonnerne),
-- og derefter betale den lave pris i checkout (create-intent læser
-- bid_amount på det accepterede bud).
--
-- Fix: triggere der for almindelige brugere (ikke service role)
--   - låser beskedens indhold, beløb, afsender, samtale og type ved UPDATE,
--   - forbyder at afsenderen selv accepterer sit eget bud/modbud, og
--   - kræver at nye beskeder oprettes med bid_status NULL eller 'pending',
--     og at kun beskeder af typen 'bid' har et beløb.
-- Appen opdaterer kun bid_status og bid_note fra klienten og opretter kun
-- bud som 'pending', så normal brug påvirkes ikke. Service role
-- (API-routes, webhooks) er undtaget.
--
-- Kør i Supabase → SQL Editor. Idempotent.

CREATE OR REPLACE FUNCTION public.guard_chat_message_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- Service role / server-side kald har ingen auth.uid() → tillad.
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.sender_id       IS DISTINCT FROM OLD.sender_id
  OR NEW.conversation_id IS DISTINCT FROM OLD.conversation_id
  OR NEW.message_type    IS DISTINCT FROM OLD.message_type
  OR NEW.content         IS DISTINCT FROM OLD.content
  OR NEW.bid_amount      IS DISTINCT FROM OLD.bid_amount THEN
    RAISE EXCEPTION 'Beskedens indhold og beløb kan ikke ændres'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.bid_status = 'accepted'
     AND OLD.bid_status IS DISTINCT FROM 'accepted'
     AND OLD.sender_id = auth.uid() THEN
    RAISE EXCEPTION 'Du kan ikke acceptere dit eget bud'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_chat_message_update ON public.chat_messages;
CREATE TRIGGER trg_guard_chat_message_update
  BEFORE UPDATE ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_message_update();

CREATE OR REPLACE FUNCTION public.guard_chat_message_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.bid_status IS NOT NULL AND NEW.bid_status <> 'pending' THEN
    RAISE EXCEPTION 'Nye bud skal oprettes som afventende'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.bid_amount IS NOT NULL AND NEW.message_type IS DISTINCT FROM 'bid' THEN
    RAISE EXCEPTION 'Kun bud-beskeder kan have et beløb'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_chat_message_insert ON public.chat_messages;
CREATE TRIGGER trg_guard_chat_message_insert
  BEFORE INSERT ON public.chat_messages
  FOR EACH ROW EXECUTE FUNCTION public.guard_chat_message_insert();
