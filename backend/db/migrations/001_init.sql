CREATE TABLE IF NOT EXISTS vehicle_positions (
    id              BIGSERIAL PRIMARY KEY,
    vehicle_id      TEXT NOT NULL,
    vehicle_label   TEXT,
    trip_id         TEXT,
    route_id        TEXT NOT NULL,
    direction_id    SMALLINT,
    latitude        DOUBLE PRECISION NOT NULL,
    longitude       DOUBLE PRECISION NOT NULL,
    bearing         REAL,
    speed_mps       REAL,
    current_status  TEXT,
    stop_id         TEXT,
    occupancy_percentage SMALLINT,
    feed_timestamp  TIMESTAMPTZ NOT NULL,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The original (vehicle_id, feed_timestamp) and (feed_timestamp) indexes were
-- dropped in 003 to save storage; time-range queries use
-- idx_vehicle_positions_speed_analysis from 002.
