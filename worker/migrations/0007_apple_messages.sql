-- Premium offers on iPhone passes: Apple has no "add message" call, so the pass shows the latest offer
-- on its back (with a lock-screen notification when it changes). This remembers which offer each pass shows.
ALTER TABLE apple_passes ADD COLUMN message_id INTEGER;
