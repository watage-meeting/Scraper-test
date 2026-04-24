-- SpotFit ranking/sort fields for gyms table
alter table public.gyms
  add column if not exists image_urls jsonb default '[]'::jsonb,
  add column if not exists base_monthly_price integer,
  add column if not exists base_monthly_plan_name text,
  add column if not exists base_monthly_price_confidence double precision not null default 0,
  add column if not exists rating_avg double precision,
  add column if not exists rating_count integer,
  add column if not exists popularity_score_raw double precision,
  add column if not exists has_trial_free boolean not null default false,
  add column if not exists has_enrollment_free boolean not null default false,
  add column if not exists campaign_text text,
  add column if not exists content_completeness_score integer not null default 0,
  add column if not exists access_score integer not null default 0,
  add column if not exists recommend_score integer not null default 0,
  add column if not exists duplicate_candidate boolean not null default false;

create index if not exists gyms_recommend_score_idx on public.gyms (recommend_score desc);
create index if not exists gyms_base_monthly_price_idx on public.gyms (base_monthly_price);
create index if not exists gyms_rating_avg_idx on public.gyms (rating_avg desc);
