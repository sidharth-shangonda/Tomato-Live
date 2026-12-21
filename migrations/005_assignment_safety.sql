-- A rider may be offered a retry, but an accepted order never enters a new offer cycle.
CREATE UNIQUE INDEX one_accepted_assignment ON offers(order_id) WHERE accepted_at IS NOT NULL;
CREATE INDEX by_slot_history ON offers(rider_id,original_slot,issued_at);

-- Turning off a login also removes the rider from subsequent dispatch searches.
-- Keep existing custody intact. Re-enabling a login requires an explicit return to service.
CREATE FUNCTION stop_dispatch_for_disabled_rider() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE riders SET accepting=false WHERE id=NEW.id;
 RETURN NEW;
END $$;
CREATE TRIGGER disable_supply AFTER UPDATE OF enabled ON actors
 FOR EACH ROW WHEN (OLD.enabled AND NOT NEW.enabled AND NEW.role='RIDER')
 EXECUTE FUNCTION stop_dispatch_for_disabled_rider();
