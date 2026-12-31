-- "no_face" is no longer a reason to reject a profile photo. Photos still on a
-- profile that were rejected only for it count as approved from now on, so they
-- cannot pause the account later or hold back a referral. Checks of photos that
-- were already removed keep their old verdict as history.
update photo_ai_checks c
set approved = true, reason = null
where c.reason = 'no_face'
  and exists (select 1 from user_photos p where p.id = c.photo_id);
