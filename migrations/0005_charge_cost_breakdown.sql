-- Persist the peak/valley split next to `cost`.
-- The Durable Object writes both at session close; read APIs parse this JSON
-- and recompute only rows that lack it (legacy rows). Without it the UI showed
-- the server total in the header but a browser-side split underneath, which
-- disagreed when the two sides weighted different energy (grid vs battery).
ALTER TABLE charges ADD COLUMN cost_breakdown TEXT;
