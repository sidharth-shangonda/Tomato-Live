-- Caller authenticates identities and scopes access. Never let clients call SQL directly.
CREATE FUNCTION record_event(oid uuid, action text, who uuid, why text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v bigint; s text;
BEGIN
 UPDATE orders SET version=version+1 WHERE id=oid RETURNING version,status INTO STRICT v,s;
 INSERT INTO timeline(order_id,version,kind,status,actor_id,reason) VALUES(oid,v,action,s,who,why);
 PERFORM pg_notify('order_change',oid::text);
END $$;

-- Order is locked before work. Each SELECT below gets a fresh statement snapshot.
CREATE FUNCTION issue(oid uuid, expected bigint, radius_meters int DEFAULT 5000, surge_enabled boolean DEFAULT true)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE o orders%ROWTYPE; j work%ROWTYPE; rid uuid; sn int; t timestamptz;
        f fixes%ROWTYPE; fid uuid; g bigint; pressure boolean:=false;
BEGIN
 SELECT * INTO o FROM orders WHERE id=oid FOR UPDATE;
 IF NOT FOUND OR o.status<>'READY' OR o.generation<>expected THEN RETURN 'STALE'; END IF;
 SELECT * INTO j FROM work WHERE order_id=oid;
 IF NOT FOUND OR j.parked OR j.kind<>'DISPATCH' OR j.generation<>expected
    OR j.run_at>clock_timestamp() THEN RETURN 'STALE'; END IF;
 IF EXISTS(SELECT 1 FROM offers WHERE order_id=oid AND slot_no IS NOT NULL)
 THEN RETURN 'BUSY'; END IF;
 IF radius_meters IS NULL OR radius_meters<=0 THEN RAISE EXCEPTION 'bad radius'; END IF;
 t:=clock_timestamp();
 SELECT r.id INTO rid FROM riders r JOIN fixes x ON x.rider_id=r.id
 WHERE r.accepting AND x.seen_at>t-interval '60 seconds'
   AND ST_DWithin(x.pos,o.pickup,radius_meters)
   AND EXISTS(SELECT 1 FROM slots a WHERE a.rider_id=r.id AND NOT EXISTS
     (SELECT 1 FROM offers b WHERE b.rider_id=r.id AND b.slot_no=a.slot_no))
   AND NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=oid AND p.rider_id=r.id
     AND p.state IN ('EXPIRED','DECLINED','REVOKED') AND p.ended_at>t-interval '60 seconds')
 ORDER BY ST_Distance(x.pos,o.pickup),r.id LIMIT 1;
 IF rid IS NULL THEN
   -- Revisit hot areas sooner without changing who wins the distance comparison.
   -- This runs only when an exact search found no eligible rider.
   IF surge_enabled THEN
     SELECT t-o.ready_at>interval '30 seconds' OR (
       SELECT count(*) FROM work w JOIN orders q ON q.id=w.order_id
       WHERE w.kind='DISPATCH' AND NOT w.parked AND ST_DWithin(q.pickup,o.pickup,1500)
     ) > 2 * greatest(1,(
       SELECT count(*) FROM fixes x JOIN riders r ON r.id=x.rider_id
       JOIN slots s ON s.rider_id=r.id
       WHERE r.accepting AND x.seen_at>t-interval '60 seconds'
       AND ST_DWithin(x.pos,o.pickup,1500)
       AND NOT EXISTS (SELECT 1 FROM offers b WHERE b.rider_id=r.id AND b.slot_no=s.slot_no)
     )) INTO pressure;
   END IF;
   UPDATE work SET misses=misses+1,last_reason=CASE WHEN pressure THEN 'SURGE_WAIT' ELSE 'NO_ELIGIBLE' END,
     run_at=t+make_interval(secs=>least(CASE WHEN pressure THEN 3 ELSE 15 END,(1<<least(4,misses)))+random()*0.25)
     WHERE order_id=oid;
   INSERT INTO attempts(order_id,generation,reason,checked_at,radius_m)
   VALUES(oid,expected,'NO_ELIGIBLE',t,radius_meters);
   RETURN 'WAIT';
 END IF;
 PERFORM 1 FROM riders WHERE id=rid AND accepting FOR UPDATE;
 IF NOT FOUND THEN RETURN 'RETRY'; END IF;
 SELECT * INTO f FROM fixes WHERE rider_id=rid FOR UPDATE;
 SELECT a.slot_no INTO sn FROM slots a WHERE a.rider_id=rid AND NOT EXISTS
   (SELECT 1 FROM offers b WHERE b.rider_id=rid AND b.slot_no=a.slot_no)
   ORDER BY a.slot_no LIMIT 1;
 t:=clock_timestamp();
 IF sn IS NULL OR f.seen_at IS NULL OR f.seen_at<=t-interval '60 seconds'
    OR NOT ST_DWithin(f.pos,o.pickup,radius_meters) THEN RETURN 'RETRY'; END IF;
 -- Re-rank against a fresh snapshot after waiting. Never lock another rider in this tx.
 IF EXISTS(SELECT 1 FROM riders r JOIN fixes x ON x.rider_id=r.id
   WHERE r.accepting AND r.id<>rid AND x.seen_at>t-interval '60 seconds'
     AND ST_DWithin(x.pos,o.pickup,radius_meters)
     AND (ST_Distance(x.pos,o.pickup),r.id)<(ST_Distance(f.pos,o.pickup),rid)
     AND EXISTS(SELECT 1 FROM slots a WHERE a.rider_id=r.id AND NOT EXISTS
       (SELECT 1 FROM offers b WHERE b.rider_id=r.id AND b.slot_no=a.slot_no))
     AND NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=oid AND p.rider_id=r.id
       AND p.state IN ('EXPIRED','DECLINED','REVOKED') AND p.ended_at>t-interval '60 seconds'))
 THEN RETURN 'RETRY'; END IF;
 t:=clock_timestamp();
 IF f.seen_at<=t-interval '60 seconds' THEN RETURN 'RETRY'; END IF;
 g:=expected+1;
 UPDATE orders SET generation=g WHERE id=oid;
 INSERT INTO offers(order_id,generation,rider_id,slot_no,original_slot,state,issued_at,expires_at)
 VALUES(oid,g,rid,sn,sn,'HELD',t,t+interval '30 seconds') RETURNING id INTO fid;
 INSERT INTO attempts(order_id,generation,reason,checked_at,radius_m,offer_id)
 VALUES(oid,g,'OFFERED',t,radius_meters,fid);
 UPDATE work SET kind='EXPIRE',generation=g,run_at=t+interval '30 seconds',
   misses=0,faults=0,last_reason=NULL WHERE order_id=oid;
 PERFORM record_event(oid,'OFFERED',NULL);
 RETURN 'OFFERED';
END $$;

-- ACCEPT and DECLINE take an authenticated rider ID. EXPIRE is worker-only.
CREATE FUNCTION decide(fid uuid, who uuid, action text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE a offers%ROWTYPE; o orders%ROWTYPE; t timestamptz; last_seen timestamptz;
        online boolean; outcome text;
BEGIN
 IF action IS NULL OR action NOT IN ('ACCEPT','DECLINE','EXPIRE') THEN RETURN 'INVALID'; END IF;
 SELECT * INTO a FROM offers WHERE id=fid;
 IF NOT FOUND OR (action<>'EXPIRE' AND a.rider_id IS DISTINCT FROM who)
 THEN RETURN 'NOT_FOUND'; END IF;
 SELECT * INTO STRICT o FROM orders WHERE id=a.order_id FOR UPDATE;
 SELECT * INTO STRICT a FROM offers WHERE id=fid FOR UPDATE;
 IF a.generation<>o.generation THEN RETURN 'STALE'; END IF;
 IF action='ACCEPT' AND a.state IN ('ASSIGNED','IN_TRANSIT') THEN RETURN 'ALREADY_ACCEPTED'; END IF;
 IF action='DECLINE' AND a.state='DECLINED' THEN RETURN 'DECLINED'; END IF;
 IF o.status<>'READY' OR a.state<>'HELD' THEN RETURN 'STALE'; END IF;
 SELECT accepting INTO online FROM riders WHERE id=a.rider_id FOR UPDATE;
 SELECT seen_at INTO last_seen FROM fixes WHERE rider_id=a.rider_id FOR UPDATE;
 -- Linearization decision after all blocking domain reads. Time is sampled once.
 t:=clock_timestamp();
 IF t>=a.expires_at THEN outcome:='EXPIRED';
 ELSIF action='EXPIRE' THEN RETURN 'EARLY';
 ELSIF action='DECLINE' THEN outcome:='DECLINED';
 ELSIF NOT online OR last_seen IS NULL OR last_seen<=t-interval '60 seconds'
   THEN outcome:='REVOKED';
 ELSE
   UPDATE offers SET state='ASSIGNED',accepted_at=t WHERE id=fid AND state='HELD'
     AND expires_at>t AND generation=o.generation;
   IF NOT FOUND THEN RETURN 'STALE'; END IF;
   DELETE FROM work WHERE order_id=o.id AND generation=o.generation;
   PERFORM record_event(o.id,'ASSIGNED',who);
   RETURN 'ASSIGNED';
 END IF;
 UPDATE offers SET state=outcome,ended_at=t,slot_no=NULL WHERE id=fid;
 INSERT INTO work(order_id,generation,kind,run_at)
 VALUES(o.id,o.generation,'DISPATCH',t)
 ON CONFLICT(order_id) DO UPDATE SET kind='DISPATCH',run_at=excluded.run_at,
 generation=excluded.generation,faults=0,misses=0,last_reason=NULL,parked=false;
 PERFORM record_event(o.id,outcome,who);
 RETURN outcome;
END $$;

-- Callers supply an authenticated actor id, never an arbitrary role from JSON.
CREATE FUNCTION advance(oid uuid, who uuid, target text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE o orders%ROWTYPE; a offers%ROWTYPE; ar text; t timestamptz;
BEGIN
 SELECT role INTO ar FROM actors WHERE id=who AND enabled;
 IF NOT FOUND THEN RETURN 'FORBIDDEN'; END IF;
 SELECT * INTO o FROM orders WHERE id=oid FOR UPDATE;
 IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
 SELECT * INTO a FROM offers WHERE order_id=oid AND generation=o.generation FOR UPDATE;
 IF target IN ('ACCEPTED','READY') THEN
   IF who<>o.restaurant_id THEN RETURN 'FORBIDDEN'; END IF;
 ELSIF target IN ('PICKED_UP','DELIVERED') THEN
   IF who IS DISTINCT FROM a.rider_id THEN RETURN 'FORBIDDEN'; END IF;
 ELSIF target='CANCELLED' THEN
   IF ar<>'ADMIN' AND who NOT IN (o.customer_id,o.restaurant_id) THEN RETURN 'FORBIDDEN'; END IF;
 ELSE RETURN 'INVALID'; END IF;
 IF o.status=target THEN RETURN 'UNCHANGED'; END IF;
 IF target='ACCEPTED' AND o.status='PLACED' THEN
   IF NOT EXISTS(SELECT 1 FROM payments WHERE order_id=oid AND state='PAID')
   THEN RETURN 'PAYMENT_REQUIRED'; END IF;
 ELSIF target='READY' AND o.status='ACCEPTED' THEN
   t:=clock_timestamp();
   INSERT INTO work(order_id,generation,kind,run_at) VALUES(oid,o.generation,'DISPATCH',t);
 ELSIF target='PICKED_UP' AND o.status='READY' AND a.state='ASSIGNED' THEN
   PERFORM 1 FROM riders WHERE id=a.rider_id FOR UPDATE;
   UPDATE offers SET state='IN_TRANSIT' WHERE id=a.id;
 ELSIF target='DELIVERED' AND o.status='PICKED_UP' AND a.state='IN_TRANSIT' THEN
   PERFORM 1 FROM riders WHERE id=a.rider_id FOR UPDATE;
   UPDATE offers SET state='DONE',ended_at=clock_timestamp(),slot_no=NULL WHERE id=a.id;
 ELSIF target='CANCELLED' AND o.status IN ('PLACED','ACCEPTED','READY') THEN
   IF a.slot_no IS NOT NULL THEN
     PERFORM 1 FROM riders WHERE id=a.rider_id FOR UPDATE;
     UPDATE offers SET state='CANCELLED',ended_at=clock_timestamp(),slot_no=NULL WHERE id=a.id;
   END IF;
   DELETE FROM work WHERE order_id=oid;
   UPDATE payments SET state='REFUND_REVIEW' WHERE order_id=oid AND state='PAID';
   IF FOUND THEN
     INSERT INTO incidents(order_id,kind) VALUES(oid,'REFUND_REVIEW') ON CONFLICT DO NOTHING;
   END IF;
 ELSE RETURN 'CONFLICT'; END IF;
 UPDATE orders SET status=target,ready_at=coalesce(t,ready_at) WHERE id=oid;
 PERFORM record_event(oid,'STATUS',who);
 RETURN 'CHANGED';
END $$;
