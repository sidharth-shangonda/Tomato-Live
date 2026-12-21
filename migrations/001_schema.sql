CREATE EXTENSION IF NOT EXISTS postgis;
CREATE TABLE actors (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 role text NOT NULL CHECK(role IN ('CUSTOMER','RIDER','RESTAURANT','ADMIN')),
 enabled boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(id,role)
);
CREATE TABLE restaurants (
 id uuid PRIMARY KEY, role text NOT NULL DEFAULT 'RESTAURANT' CHECK(role='RESTAURANT'),
 pickup geography(Point,4326) NOT NULL,
 FOREIGN KEY(id,role) REFERENCES actors(id,role)
);
CREATE TABLE riders (
 id uuid PRIMARY KEY, role text NOT NULL DEFAULT 'RIDER' CHECK(role='RIDER'),
 accepting boolean NOT NULL DEFAULT true,
 FOREIGN KEY(id,role) REFERENCES actors(id,role)
);
-- Capacity is exactly the number of rows for this rider. Delete only free slots.
CREATE TABLE slots (
 rider_id uuid REFERENCES riders, slot_no int CHECK(slot_no>0),
 PRIMARY KEY(rider_id,slot_no)
);
CREATE TABLE fixes (
 rider_id uuid PRIMARY KEY REFERENCES riders,
 pos geography(Point,4326) NOT NULL, observed_at timestamptz NOT NULL,
 seen_at timestamptz NOT NULL, ping_id uuid, revision bigint NOT NULL CHECK(revision>0),
 prev_pos geography(Point,4326), prev_seen timestamptz
);
CREATE INDEX fixes_geo ON fixes USING gist(pos);
CREATE INDEX fixes_time ON fixes(seen_at);
CREATE TABLE orders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_id uuid NOT NULL,
 customer_role text NOT NULL DEFAULT 'CUSTOMER' CHECK(customer_role='CUSTOMER'),
 FOREIGN KEY(customer_id,customer_role) REFERENCES actors(id,role),
 restaurant_id uuid NOT NULL REFERENCES restaurants,
 pickup geography(Point,4326) NOT NULL, dropoff geography(Point,4326) NOT NULL,
 total integer NOT NULL CHECK(total>0),
 status text NOT NULL DEFAULT 'PLACED'
  CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), ready_at timestamptz,
 generation bigint NOT NULL DEFAULT 0 CHECK(generation>=0),
 version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 UNIQUE(id,customer_id), UNIQUE(id,total),
 CHECK(status NOT IN ('READY','PICKED_UP','DELIVERED') OR ready_at IS NOT NULL)
);
CREATE INDEX by_customer ON orders(customer_id,created_at DESC);
CREATE INDEX by_store ON orders(restaurant_id,status);
CREATE INDEX waiting ON orders(ready_at,id) WHERE status='READY';
CREATE TABLE creation_keys (
 customer_id uuid NOT NULL, key text CHECK(length(key) BETWEEN 1 AND 128),
 request_digest bytea NOT NULL, order_id uuid NOT NULL UNIQUE, response jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(customer_id,key),
 FOREIGN KEY(order_id,customer_id) REFERENCES orders(id,customer_id) DEFERRABLE INITIALLY DEFERRED
);
-- No row means pending. Each event is authenticated and semantically validated first.
CREATE TABLE payment_events (
 provider text, event_id text CHECK(length(event_id) BETWEEN 1 AND 200),
 order_id uuid NOT NULL, amount integer NOT NULL,
 event_type text NOT NULL CHECK(event_type='payment.succeeded'),
 digest bytea NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(provider,event_id), UNIQUE(provider,event_id,order_id),
 FOREIGN KEY(order_id,amount) REFERENCES orders(id,total)
);
CREATE INDEX payment_history ON payment_events(order_id,received_at);
CREATE TABLE payments (
 order_id uuid PRIMARY KEY REFERENCES orders, provider text NOT NULL, event_id text NOT NULL,
 state text NOT NULL CHECK(state IN ('PAID','REFUND_REVIEW')),
 paid_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(provider,event_id,order_id) REFERENCES payment_events(provider,event_id,order_id)
);
-- One lifecycle row joins the offer, its reservation and its eventual assignment.
CREATE TABLE offers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
 generation bigint NOT NULL CHECK(generation>0), rider_id uuid NOT NULL REFERENCES riders,
 slot_no int, original_slot int NOT NULL CHECK(original_slot>0),
 state text NOT NULL CHECK(state IN
 ('HELD','ASSIGNED','IN_TRANSIT','DECLINED','EXPIRED','REVOKED','DONE','CANCELLED')),
 issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 accepted_at timestamptz, ended_at timestamptz,
 UNIQUE(order_id,generation),
 FOREIGN KEY(rider_id,slot_no) REFERENCES slots(rider_id,slot_no),
 CHECK(expires_at=issued_at+interval '30 seconds'),
 CHECK(slot_no IS NULL OR slot_no=original_slot),
 CHECK((state IN ('HELD','ASSIGNED','IN_TRANSIT')) = (slot_no IS NOT NULL)),
 CHECK((slot_no IS NULL) = (ended_at IS NOT NULL)),
 CHECK(accepted_at IS NULL OR (accepted_at>=issued_at AND accepted_at<expires_at)),
 CHECK(state NOT IN ('HELD','EXPIRED','DECLINED') OR accepted_at IS NULL),
 CHECK(state NOT IN ('ASSIGNED','IN_TRANSIT','DONE') OR accepted_at IS NOT NULL),
 CHECK(ended_at IS NULL OR ended_at>=coalesce(accepted_at,issued_at))
);
CREATE UNIQUE INDEX one_live_order ON offers(order_id) WHERE slot_no IS NOT NULL;
CREATE UNIQUE INDEX one_live_slot ON offers(rider_id,slot_no) WHERE slot_no IS NOT NULL;
CREATE INDEX offer_inbox ON offers(rider_id,expires_at) WHERE state='HELD';
CREATE INDEX due_expiry ON offers(expires_at) WHERE state='HELD';
CREATE INDEX offer_history ON offers(order_id,rider_id,issued_at DESC);
-- A single coalesced job per order. Lock orders before mutating this row.
CREATE TABLE work (
 order_id uuid PRIMARY KEY REFERENCES orders, generation bigint NOT NULL,
 kind text NOT NULL CHECK(kind IN ('DISPATCH','EXPIRE')),
 run_at timestamptz NOT NULL, misses int NOT NULL DEFAULT 0 CHECK(misses>=0),
 faults int NOT NULL DEFAULT 0 CHECK(faults>=0), last_reason text,
 parked boolean NOT NULL DEFAULT false
);
CREATE INDEX work_due ON work(run_at,order_id) WHERE NOT parked;
-- Append-only timeline doubles as a transactional outbox for state snapshots.
CREATE TABLE timeline (
 order_id uuid REFERENCES orders, version bigint CHECK(version>0),
 kind text NOT NULL, status text NOT NULL, actor_id uuid REFERENCES actors,
 reason text, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(order_id,version)
);
CREATE TABLE attempts (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders,
 generation bigint NOT NULL, reason text NOT NULL, checked_at timestamptz NOT NULL,
 radius_m int NOT NULL CHECK(radius_m>0), offer_id uuid REFERENCES offers
);
CREATE INDEX attempt_tail ON attempts(order_id,checked_at DESC);
CREATE TABLE incidents (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders,
 kind text NOT NULL, opened_at timestamptz NOT NULL DEFAULT clock_timestamp(), resolved_at timestamptz,
 CHECK(resolved_at IS NULL OR resolved_at>=opened_at)
);
CREATE UNIQUE INDEX unresolved ON incidents(order_id,kind) WHERE resolved_at IS NULL;
CREATE FUNCTION check_order_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.status<>'PLACED' THEN RAISE EXCEPTION 'initial state' USING ERRCODE='23514'; END IF;
   RETURN NEW;
 END IF;
 IF NEW.status=OLD.status THEN RETURN NEW; END IF;
 IF NOT ((OLD.status='PLACED' AND NEW.status='ACCEPTED') OR
         (OLD.status='ACCEPTED' AND NEW.status='READY') OR
         (OLD.status='READY' AND NEW.status='PICKED_UP') OR
         (OLD.status='PICKED_UP' AND NEW.status='DELIVERED') OR
         (OLD.status IN ('PLACED','ACCEPTED','READY') AND NEW.status='CANCELLED'))
 THEN RAISE EXCEPTION 'illegal transition' USING ERRCODE='23514'; END IF;
 IF NEW.status='ACCEPTED' AND NOT EXISTS
 (SELECT 1 FROM payments WHERE order_id=NEW.id AND state='PAID')
 THEN RAISE EXCEPTION 'payment required' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_order BEFORE INSERT OR UPDATE OF status ON orders
FOR EACH ROW EXECUTE FUNCTION check_order_transition();
