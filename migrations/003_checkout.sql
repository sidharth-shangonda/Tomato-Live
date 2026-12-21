-- Assumes authenticated customer, validated inputs and verified webhook bytes.
CREATE FUNCTION create_once(cid uuid, store_id uuid, key_text text, fingerprint bytea,
                             price integer, lat float8, lng float8)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE oid uuid:=gen_random_uuid(); payload jsonb; previous creation_keys%ROWTYPE;
BEGIN
 payload:=jsonb_build_object('id',oid,'status','PLACED','total',price);
 INSERT INTO creation_keys(customer_id,key,request_digest,order_id,response)
 VALUES(cid,key_text,fingerprint,oid,payload) ON CONFLICT(customer_id,key) DO NOTHING;
 IF NOT FOUND THEN
   SELECT * INTO STRICT previous FROM creation_keys WHERE customer_id=cid AND key=key_text;
   IF previous.request_digest<>fingerprint THEN
     RAISE EXCEPTION 'KEY_CONFLICT' USING ERRCODE='P0001';
   END IF;
   RETURN previous.response;
 END IF;
 INSERT INTO orders(id,customer_id,restaurant_id,pickup,dropoff,total)
 SELECT oid,cid,store_id,pickup,ST_SetSRID(ST_MakePoint(lng,lat),4326)::geography,price
 FROM restaurants WHERE id=store_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'UNKNOWN_STORE' USING ERRCODE='P0002'; END IF;
 INSERT INTO timeline(order_id,version,kind,status,actor_id) VALUES(oid,1,'STATUS','PLACED',cid);
 RETURN payload;
END $$;

CREATE FUNCTION pay_once(oid uuid, eid text, value_paid integer, fingerprint bytea)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE o orders%ROWTYPE; prior payment_events%ROWTYPE; result text;
BEGIN
 SELECT * INTO o FROM orders WHERE id=oid FOR UPDATE;
 IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
 IF o.total IS DISTINCT FROM value_paid THEN RETURN 'AMOUNT_MISMATCH'; END IF;
 INSERT INTO payment_events(provider,event_id,order_id,amount,event_type,digest)
 VALUES('mock',eid,oid,value_paid,'payment.succeeded',fingerprint) ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN
   SELECT * INTO STRICT prior FROM payment_events WHERE provider='mock' AND event_id=eid;
   IF prior.order_id<>oid OR prior.digest<>fingerprint THEN RETURN 'EVENT_CONFLICT'; END IF;
   RETURN 'DUPLICATE';
 END IF;
 result:=CASE WHEN o.status='CANCELLED' THEN 'REFUND_REVIEW' ELSE 'PAID' END;
 INSERT INTO payments(order_id,provider,event_id,state) VALUES(oid,'mock',eid,result)
 ON CONFLICT(order_id) DO NOTHING;
 IF NOT FOUND THEN
   INSERT INTO incidents(order_id,kind) VALUES(oid,'EXTRA_SUCCESS') ON CONFLICT DO NOTHING;
   RETURN 'EXTRA_SUCCESS';
 END IF;
 IF result='REFUND_REVIEW' THEN
   INSERT INTO incidents(order_id,kind) VALUES(oid,result) ON CONFLICT DO NOTHING;
 END IF;
 PERFORM record_event(oid,result,NULL);
 RETURN result;
END $$;
