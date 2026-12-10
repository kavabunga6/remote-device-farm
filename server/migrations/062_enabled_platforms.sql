ALTER TABLE launch_settings ADD COLUMN enabled_platforms text[] NOT NULL
  DEFAULT ARRAY['android','web','ios']::text[]
  CHECK (enabled_platforms <@ ARRAY['android','web','ios']::text[]);
