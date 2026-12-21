CREATE INDEX pickup_index ON orders USING gist(pickup) WHERE status='READY';
CREATE INDEX active_claims ON offers (rider_id,accepted_at) WHERE slot_no IS NOT NULL;
CREATE TABLE worker_heartbeats(
  worker_id uuid PRIMARY KEY, seen_at timestamptz NOT NULL
);
-- Recomputed only while holding the rider's row lock, never used for capacity.
CREATE TABLE route_plans(
 rider_id uuid PRIMARY KEY REFERENCES riders,
 stops jsonb NOT NULL CHECK(jsonb_typeof(stops)='array'),
 delays jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION notify_supply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.seen_at-OLD.seen_at>=interval '60 seconds' THEN
  PERFORM pg_notify('supply',NEW.rider_id::text);
 END IF;
 PERFORM pg_notify('position',NEW.rider_id::text);
 RETURN NEW;
END $$;
CREATE TRIGGER new_fix AFTER INSERT OR UPDATE ON fixes FOR EACH ROW EXECUTE FUNCTION notify_supply();
CREATE FUNCTION slot_released() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.slot_no IS NOT NULL AND NEW.slot_no IS NULL THEN
  PERFORM pg_notify('supply',NEW.rider_id::text);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER free_slot AFTER UPDATE ON offers FOR EACH ROW EXECUTE FUNCTION slot_released();

