-- A woman now sees up to three of the people who liked her at once (was one a
-- day), so a day can hold several reveals.
ALTER TABLE like_reveals DROP CONSTRAINT like_reveals_pkey;
ALTER TABLE like_reveals ADD CONSTRAINT like_reveals_pkey PRIMARY KEY (user_id, revealed_on, swiper_id);
