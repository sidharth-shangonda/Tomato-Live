-- All results should be empty for this design. Run against a consistent snapshot.
-- Run during stress at barriers and again after the worker has drained.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT order_id FROM offers WHERE slot_no IS NOT NULL GROUP BY order_id HAVING count(*)>1;
SELECT rider_id,slot_no FROM offers WHERE slot_no IS NOT NULL GROUP BY rider_id,slot_no HAVING count(*)>1;
SELECT rider_id FROM offers f WHERE slot_no IS NOT NULL GROUP BY rider_id
 HAVING count(*)>(SELECT count(*) FROM slots s WHERE s.rider_id=f.rider_id);
SELECT id FROM offers WHERE accepted_at>=expires_at OR accepted_at<issued_at;
SELECT o.id FROM orders o LEFT JOIN payments p ON p.order_id=o.id
 WHERE o.status IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') AND p.state IS DISTINCT FROM 'PAID';
SELECT o.id FROM orders o LEFT JOIN offers f ON f.order_id=o.id AND f.slot_no IS NOT NULL
 LEFT JOIN work w ON w.order_id=o.id
 WHERE (o.status='READY' AND f.id IS NULL AND w.kind IS DISTINCT FROM 'DISPATCH')
 OR (f.state='HELD' AND (w.kind IS DISTINCT FROM 'EXPIRE' OR w.run_at<>f.expires_at AND w.faults=0))
 OR (f.id IS NOT NULL AND (f.generation<>o.generation OR
       (f.state IN ('ASSIGNED','HELD') AND o.status<>'READY') OR
       (f.state='IN_TRANSIT' AND o.status<>'PICKED_UP')))
 OR (o.status='PICKED_UP' AND f.state IS DISTINCT FROM 'IN_TRANSIT')
 OR (w.order_id IS NOT NULL AND (o.status<>'READY' OR w.generation<>o.generation
    OR f.state='ASSIGNED' OR w.parked));
-- Detect historical overlaps with half-open intervals. Zero-duration intervals are empty.
WITH spans AS (
 SELECT id,order_id,rider_id,original_slot,issued_at,
        coalesce(ended_at,'infinity'::timestamptz) until_at
 FROM offers WHERE ended_at IS NULL OR ended_at>issued_at
), previous AS (
 SELECT id,issued_at,
   max(until_at) OVER (PARTITION BY order_id ORDER BY issued_at,id
     ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS order_until,
   max(until_at) OVER (PARTITION BY rider_id,original_slot ORDER BY issued_at,id
     ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS slot_until
 FROM spans
)
SELECT id FROM previous WHERE issued_at<order_until OR issued_at<slot_until;
WITH h AS (
 SELECT order_id,version,status,lag(status) OVER (PARTITION BY order_id ORDER BY version) prev
 FROM timeline WHERE kind='STATUS')
SELECT * FROM h WHERE CASE
 WHEN prev IS NULL THEN status<>'PLACED' OR version<>1
 WHEN prev='PLACED' THEN status NOT IN ('ACCEPTED','CANCELLED')
 WHEN prev='ACCEPTED' THEN status NOT IN ('READY','CANCELLED')
 WHEN prev='READY' THEN status NOT IN ('PICKED_UP','CANCELLED')
 WHEN prev='PICKED_UP' THEN status<>'DELIVERED' ELSE true END;
SELECT order_id FROM timeline WHERE kind IN ('PAID','REFUND_REVIEW')
 GROUP BY order_id HAVING count(*)>1;
SELECT o.id FROM orders o LEFT JOIN timeline h ON o.id=h.order_id GROUP BY o.id
 HAVING count(h.version)<>o.version OR max(h.version)<>o.version;
SELECT o.id FROM orders o LEFT JOIN creation_keys k ON k.order_id=o.id WHERE k.order_id IS NULL;
SELECT order_id FROM offers WHERE accepted_at IS NOT NULL GROUP BY order_id HAVING count(*)>1;
-- Application-level invariants that individual foreign keys cannot enforce.
SELECT o.id FROM orders o LEFT JOIN LATERAL (
 SELECT status FROM timeline t WHERE t.order_id=o.id AND t.kind='STATUS' ORDER BY version DESC LIMIT 1
) latest ON true WHERE o.status IS DISTINCT FROM latest.status;
SELECT o.id FROM orders o LEFT JOIN offers f ON f.order_id=o.id AND f.generation=o.generation
 WHERE (o.status='DELIVERED' AND f.state IS DISTINCT FROM 'DONE')
    OR (f.state='DONE' AND o.status<>'DELIVERED');
SELECT o.id FROM orders o JOIN payments p ON p.order_id=o.id
 WHERE (o.status='CANCELLED') IS DISTINCT FROM (p.state='REFUND_REVIEW');
COMMIT;
