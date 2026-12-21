-- Keep one row per rider. Bound replay memory even when clients attach a UUID to every ping.
ALTER TABLE fixes ADD COLUMN recent_ping_ids uuid[] NOT NULL DEFAULT '{}'
 CHECK (cardinality(recent_ping_ids)<=256);
UPDATE fixes SET recent_ping_ids=ARRAY[ping_id] WHERE ping_id IS NOT NULL;

-- Moving into range is new supply for a waiting order even if the rider was already online.
-- The worker coalesces these hints, checks free slots and still makes the decision under locks.
CREATE OR REPLACE FUNCTION notify_supply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.seen_at-OLD.seen_at>=interval '60 seconds'
    OR NOT ST_Equals(NEW.pos::geometry,OLD.pos::geometry) THEN
   PERFORM pg_notify('supply',NEW.rider_id::text);
 END IF;
 PERFORM pg_notify('position',NEW.rider_id::text);
 RETURN NEW;
END $$;
