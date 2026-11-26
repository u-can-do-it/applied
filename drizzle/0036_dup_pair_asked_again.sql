-- The AI's duplicate check runs in a scrape run before the new jobs' ads are read, so it mostly judged a new job
-- on its title alone, against the other job's ad. A pair it then called "not the same" was never asked again:
-- Luxoft DXC's "Senior React developer" (Bulldog, no ad yet) and Luxoft's (LinkedIn, an orthodontics project)
-- stayed two jobs, though the Bulldog ad, read five minutes later, is that project. ai_dup_pairs now says
-- whether each job's ad was there when the pair was decided (true for the pairs you merged and, by default,
-- for the code before this); ai_dup_candidates proposes a "not the same" pair again once an ad it lacked is
-- read. A "same" pair is merged or linked already, and stays decided.
--
-- The "not the same" pairs decided before an ad of theirs was first read get false for that job: about 800 of
-- 1,100, asked again when a run's range covers them (a scrape run's: the last 3 days, about 120 now). Written
-- by `npm run db:generate` and made idempotent by hand (`if not exists`; the update finds the same rows, as a
-- pair asked again gets a new decided_at; `create or replace`). The previous code never names the columns
-- and its inserts get the default; but it doesn't clear the flags of a pair it's asked again, so until the
-- deploy each of its runs may ask such pairs again (up to 60 a run): deploy right after migrating.
ALTER TABLE "ai_dup_pairs" ADD COLUMN IF NOT EXISTS "a_had_text" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_dup_pairs" ADD COLUMN IF NOT EXISTS "b_had_text" boolean DEFAULT true NOT NULL;--> statement-breakpoint

-- when each job's first ad was read (its merged-in jobs' ads count, as the function's excerpt takes them)
with first_ad as (
  select coalesce(l.job_key, o.job_key) as job_key, min(d.fetched_at) as at
  from public.offers o
  join public.offer_details d on d.src = o.src and d.id = o.id and d.status = 'ok' and d.description is not null
  left join public.job_links l on l.dup_key = o.job_key
  group by 1
),
late as (
  select p.key_a, p.key_b,
         coalesce(a.at <= p.decided_at, false) as a_had, coalesce(b.at <= p.decided_at, false) as b_had
  from public.ai_dup_pairs p
  left join first_ad a on a.job_key = p.key_a
  left join first_ad b on b.job_key = p.key_b
  where not p.same and (a.at > p.decided_at or b.at > p.decided_at)
)
update public.ai_dup_pairs p
   set a_had_text = p.a_had_text and late.a_had,
       b_had_text = p.b_had_text and late.b_had
  from late
 where late.key_a = p.key_a and late.key_b = p.key_b;
--> statement-breakpoint

create or replace function public.ai_dup_candidates(p_gte timestamptz default null, p_lt timestamptz default null,
                                                    p_limit integer default 60, p_max_days integer default 30)
returns table (key_a text, key_b text, sim real,
               a_title text, a_company text, a_seniority text, a_remote boolean, a_src text, a_first_seen timestamptz, a_excerpt text,
               b_title text, b_company text, b_seniority text, b_remote boolean, b_src text, b_first_seen timestamptz, b_excerpt text)
language sql stable set search_path = '' as $$
  with jobs as (
    select u.dup_key as job_key, u.company_key, u.title, u.company, u.seniority, u.remote, u.src, u.first_seen,
           lower(public.jw_unaccent(u.title)) as title_norm,
           exists (select 1 from public.archived_jobs x where x.dup_key = u.dup_key) as archived
    from public.offers_unique u
    where u.company_key <> ''
  ),
  pairs as (
    select distinct on (least(a.job_key, b.job_key), greatest(a.job_key, b.job_key))
      a.job_key as ka, b.job_key as kb, extensions.similarity(a.title_norm, b.title_norm) as sim
    from jobs a
    join jobs b
      on b.job_key <> a.job_key
     and b.first_seen > a.first_seen - make_interval(days => p_max_days)
     and b.first_seen < a.first_seen + make_interval(days => p_max_days)
     -- under 30 days apart they'd be merged: never an archived job
     and ((not a.archived and not b.archived)
          or b.first_seen <= a.first_seen - interval '30 days' or b.first_seen >= a.first_seen + interval '30 days')
     and split_part(a.job_key, '~', 1) <> split_part(b.job_key, '~', 1)
     and (a.company_key = b.company_key
          or (least(length(a.company_key), length(b.company_key)) >= 4
              and (a.company_key like b.company_key || '%' or b.company_key like a.company_key || '%')))
    where (p_gte is null or a.first_seen >= p_gte)
      and (p_lt is null or a.first_seen < p_lt)
      and extensions.similarity(a.title_norm, b.title_norm) >= 0.45
      -- decided, unless "not the same" without an ad that has been read since
      and not exists (select 1 from public.ai_dup_pairs d
                      where d.key_a = least(a.job_key, b.job_key) and d.key_b = greatest(a.job_key, b.job_key)
                        and (d.same
                             or ((d.a_had_text or not exists (
                                   select 1 from public.offers o2
                                     join public.offer_details t on t.src = o2.src and t.id = o2.id and t.status = 'ok' and t.description is not null
                                     left join public.job_links l2 on l2.dup_key = o2.job_key
                                    where coalesce(l2.job_key, o2.job_key) = d.key_a))
                                 and (d.b_had_text or not exists (
                                   select 1 from public.offers o2
                                     join public.offer_details t on t.src = o2.src and t.id = o2.id and t.status = 'ok' and t.description is not null
                                     left join public.job_links l2 on l2.dup_key = o2.job_key
                                    where coalesce(l2.job_key, o2.job_key) = d.key_b)))))
    order by least(a.job_key, b.job_key), greatest(a.job_key, b.job_key)
  ),
  top as (select * from pairs order by sim desc limit p_limit)
  select least(t.ka, t.kb), greatest(t.ka, t.kb), t.sim,
         a.title, a.company, a.seniority, a.remote, a.src, a.first_seen,
         (select left(d.description, 700) from public.offers o2
            join public.offer_details d on d.src = o2.src and d.id = o2.id and d.status = 'ok' and d.description is not null
            left join public.job_links l2 on l2.dup_key = o2.job_key
           where coalesce(l2.job_key, o2.job_key) = a.job_key limit 1),
         b.title, b.company, b.seniority, b.remote, b.src, b.first_seen,
         (select left(d.description, 700) from public.offers o2
            join public.offer_details d on d.src = o2.src and d.id = o2.id and d.status = 'ok' and d.description is not null
            left join public.job_links l2 on l2.dup_key = o2.job_key
           where coalesce(l2.job_key, o2.job_key) = b.job_key limit 1)
  from top t
  join jobs a on a.job_key = least(t.ka, t.kb)
  join jobs b on b.job_key = greatest(t.ka, t.kb)
$$;
revoke execute on function public.ai_dup_candidates(timestamptz, timestamptz, integer, integer) from public, anon, authenticated;
--> statement-breakpoint

notify pgrst, 'reload schema';
