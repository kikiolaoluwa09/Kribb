# Finding a home, with 10,000 live homes

Written by `WRITE_EXPLAIN=1 pnpm vitest run test/listings/performance.test.ts` on invented data. The test checks the targets and the indexes on every run. Times are from one development machine, through the whole API, one call at a time.

| Request | p95 | Target | Largest answer |
|---|---|---|---|
| newest first | 29 ms | 500 ms | 35.9 KB |
| by price, one area | 25 ms | 500 ms | 36.2 KB |
| by total price, up to a budget | 27 ms | 500 ms | 35.9 KB |
| by total price, no budget | 41 ms | 500 ms | 35.8 KB |
| a street, misspelt | 126 ms | 500 ms | 36.0 KB |
| best match | 229 ms | 500 ms | 36.1 KB |
| inside a map box | 28 ms | 500 ms | 36.0 KB |
| map, a neighbourhood | 6 ms | 500 ms | 3.5 KB |
| map, all of Lagos | 43 ms | 500 ms | 1.4 KB |
| feed | 25 ms | 500 ms | 35.9 KB |
| a home | 22 ms | 300 ms | 3.5 KB |
| similar homes | 14 ms | 300 ms | 7.2 KB |

## newest first

`GET /v1/search?limit=50`

```
Limit (actual rows=300 loops=1)
  ->  Sort (actual rows=300 loops=1)
        Sort Key: (md5(((id)::text || '5c5b53d1'::text)))
        Sort Method: quicksort  Memory: 64kB
        ->  Bitmap Heap Scan on listings (actual rows=300 loops=1)
              Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
              Heap Blocks: exact=257
              ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                    Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 1.138 ms
Execution Time: 1.941 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=1500 loops=1)
        ->  Seq Scan on listings (actual rows=1500 loops=1)
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
Planning Time: 0.168 ms
Execution Time: 1.155 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Index Scan using listings_live_recent on listings (actual rows=51 loops=1)
        Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> ALL ('{<ids>}'::uuid[])))
        Rows Removed by Filter: 2
Planning Time: 0.769 ms
Execution Time: 11.266 ms
```

```
Bitmap Heap Scan on listings (actual rows=51 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
  Heap Blocks: exact=50
  ->  Bitmap Index Scan on listings_pkey (actual rows=51 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.200 ms
Execution Time: 0.287 ms
```

## by price, one area

`GET /v1/search?limit=50&sort=price_asc&area_ids=<id>`

```
Limit (actual rows=4 loops=1)
  ->  Sort (actual rows=4 loops=1)
        Sort Key: (md5(((id)::text || 'bd649726'::text)))
        Sort Method: quicksort  Memory: 25kB
        ->  Bitmap Heap Scan on listings (actual rows=4 loops=1)
              Recheck Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text) AND (id = ANY ('{<ids>}'::uuid[])))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)))
              Heap Blocks: exact=4
              ->  BitmapAnd (actual rows=0 loops=1)
                    ->  Bitmap Index Scan on listings_feed (actual rows=166 loops=1)
                          Index Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
                    ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                          Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.297 ms
Execution Time: 0.524 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=20 loops=1)
        ->  Bitmap Heap Scan on listings (actual rows=20 loops=1)
              Recheck Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)))
              Heap Blocks: exact=20
              ->  Bitmap Index Scan on listings_feed (actual rows=166 loops=1)
                    Index Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
Planning Time: 0.191 ms
Execution Time: 0.101 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Result (actual rows=51 loops=1)
        ->  Sort (actual rows=51 loops=1)
              Sort Key: annual_rent, id
              Sort Method: top-N heapsort  Memory: 69kB
              ->  Bitmap Heap Scan on listings (actual rows=162 loops=1)
                    Recheck Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> ALL ('{<ids>}'::uuid[])))
                    Rows Removed by Filter: 4
                    Heap Blocks: exact=166
                    ->  Bitmap Index Scan on listings_feed (actual rows=166 loops=1)
                          Index Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
Planning Time: 0.215 ms
Execution Time: 0.606 ms
```

```
Bitmap Heap Scan on listings (actual rows=4 loops=1)
  Recheck Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text) AND (id = ANY ('{<ids>}'::uuid[])))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)))
  Heap Blocks: exact=4
  ->  BitmapAnd (actual rows=0 loops=1)
        ->  Bitmap Index Scan on listings_feed (actual rows=166 loops=1)
              Index Cond: ((area_id = ANY ('{<id>}'::uuid[])) AND (status = 'live'::text))
        ->  Bitmap Index Scan on listings_pkey (actual rows=4 loops=1)
              Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.163 ms
Execution Time: 0.085 ms
```

## by total price, up to a budget

`GET /v1/search?limit=50&sort=price_desc&price_mode=total&rent_max=100000000`

```
Limit (actual rows=116 loops=1)
  ->  Sort (actual rows=116 loops=1)
        Sort Key: (md5(((id)::text || '49ed1e9d'::text)))
        Sort Method: quicksort  Memory: 40kB
        ->  Bitmap Heap Scan on listings (actual rows=116 loops=1)
              Recheck Cond: ((annual_rent <= '450000000'::bigint) AND (status = 'live'::text) AND (id = ANY ('{<ids>}'::uuid[])))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END) <= '450000000'::bigint))
              Rows Removed by Filter: 15
              Heap Blocks: exact=122
              ->  BitmapAnd (actual rows=0 loops=1)
                    ->  Bitmap Index Scan on listings_live_rent (actual rows=4445 loops=1)
                          Index Cond: (annual_rent <= '450000000'::bigint)
                    ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                          Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.438 ms
Execution Time: 1.526 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=580 loops=1)
        ->  Seq Scan on listings (actual rows=580 loops=1)
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (annual_rent <= '450000000'::bigint) AND (status = 'live'::text) AND ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END) <= '450000000'::bigint))
              Rows Removed by Filter: 841
Planning Time: 0.201 ms
Execution Time: 1.097 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Result (actual rows=51 loops=1)
        ->  Sort (actual rows=51 loops=1)
              Sort Key: ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END)) DESC, id DESC
              Sort Method: top-N heapsort  Memory: 58kB
              ->  Bitmap Heap Scan on listings (actual rows=3958 loops=1)
                    Recheck Cond: ((annual_rent <= '450000000'::bigint) AND (status = 'live'::text))
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> ALL ('{<ids>}'::uuid[])) AND ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END) <= '450000000'::bigint))
                    Rows Removed by Filter: 487
                    Heap Blocks: exact=1000
                    ->  Bitmap Index Scan on listings_live_rent (actual rows=4445 loops=1)
                          Index Cond: (annual_rent <= '450000000'::bigint)
Planning Time: 0.413 ms
Execution Time: 9.108 ms
```

```
Bitmap Heap Scan on listings (actual rows=51 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (annual_rent <= '450000000'::bigint) AND (status = 'live'::text) AND ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END) <= '450000000'::bigint))
  Heap Blocks: exact=49
  ->  Bitmap Index Scan on listings_pkey (actual rows=51 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.216 ms
Execution Time: 0.268 ms
```

## by total price, no budget

`GET /v1/search?limit=50&sort=price_asc&price_mode=total`

```
Limit (actual rows=300 loops=1)
  ->  Sort (actual rows=300 loops=1)
        Sort Key: (md5(((id)::text || 'd88bccc1'::text)))
        Sort Method: quicksort  Memory: 64kB
        ->  Bitmap Heap Scan on listings (actual rows=300 loops=1)
              Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
              Heap Blocks: exact=257
              ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                    Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.281 ms
Execution Time: 1.175 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=1500 loops=1)
        ->  Seq Scan on listings (actual rows=1500 loops=1)
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
Planning Time: 0.166 ms
Execution Time: 0.615 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Result (actual rows=51 loops=1)
        ->  Sort (actual rows=51 loops=1)
              Sort Key: ((((annual_rent + caution_deposit) + CASE WHEN (agent_commission_payer = 'renter'::text) THEN ((((2 * annual_rent) * agent_commission_bps) + 10000) / 20000) ELSE '0'::bigint END) + CASE WHEN (agent_id IS NOT NULL) THEN ((((2 * annual_rent) * 200) + 10000) / 20000) ELSE '0'::bigint END)), id
              Sort Method: top-N heapsort  Memory: 55kB
              ->  Seq Scan on listings (actual rows=9700 loops=1)
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND (id <> ALL ('{<ids>}'::uuid[])))
                    Rows Removed by Filter: 300
Planning Time: 0.313 ms
Execution Time: 12.185 ms
```

```
Bitmap Heap Scan on listings (actual rows=51 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
  Heap Blocks: exact=50
  ->  Bitmap Index Scan on listings_pkey (actual rows=51 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.187 ms
Execution Time: 0.271 ms
```

## a street, misspelt

`GET /v1/search?limit=50&q=herbert macauley`

```
Limit (actual rows=42 loops=1)
  ->  Sort (actual rows=42 loops=1)
        Sort Key: (md5(((id)::text || 'dde70769'::text)))
        Sort Method: quicksort  Memory: 30kB
        ->  Bitmap Heap Scan on listings (actual rows=42 loops=1)
              Recheck Cond: (((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)) AND (id = ANY ('{<ids>}'::uuid[])))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)))
              Heap Blocks: exact=42
              ->  BitmapAnd (actual rows=0 loops=1)
                    ->  BitmapOr (actual rows=0 loops=1)
                          ->  Bitmap Index Scan on listings_search_text (actual rows=1428 loops=1)
                                Index Cond: (search_text ~~* '%admiralty%'::text)
                          ->  Bitmap Index Scan on listings_search_text (actual rows=1428 loops=1)
                                Index Cond: (search_text %> 'admiralty'::text)
                          ->  Bitmap Index Scan on listings_text (actual rows=0 loops=1)
                                Index Cond: (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)
                    ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                          Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 2.413 ms
Execution Time: 2.086 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=210 loops=1)
        ->  Bitmap Heap Scan on listings (actual rows=210 loops=1)
              Recheck Cond: ((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)))
              Heap Blocks: exact=147
              ->  BitmapOr (actual rows=0 loops=1)
                    ->  Bitmap Index Scan on listings_search_text (actual rows=1428 loops=1)
                          Index Cond: (search_text ~~* '%admiralty%'::text)
                    ->  Bitmap Index Scan on listings_search_text (actual rows=1428 loops=1)
                          Index Cond: (search_text %> 'admiralty'::text)
                    ->  Bitmap Index Scan on listings_text (actual rows=0 loops=1)
                          Index Cond: (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)
Planning Time: 1.119 ms
Execution Time: 1.922 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Index Scan using listings_live_recent on listings (actual rows=51 loops=1)
        Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> ALL ('{<ids>}'::uuid[])) AND ((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)))
        Rows Removed by Filter: 327
Planning Time: 1.229 ms
Execution Time: 23.302 ms
```

```
Bitmap Heap Scan on listings (actual rows=42 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%admiralty%'::text) OR ('admiralty'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''admiralti'''::tsquery)))
  Heap Blocks: exact=42
  ->  Bitmap Index Scan on listings_pkey (actual rows=42 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 1.270 ms
Execution Time: 0.370 ms
```

## best match

`GET /v1/search?limit=50&sort=best_match&q=district%201`

```
Limit (actual rows=300 loops=1)
  ->  Sort (actual rows=300 loops=1)
        Sort Key: (md5(((id)::text || 'aeea94ee'::text)))
        Sort Method: quicksort  Memory: 64kB
        ->  Bitmap Heap Scan on listings (actual rows=300 loops=1)
              Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%district 51%'::text) OR ('district 51'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''district'' & ''51'''::tsquery)))
              Heap Blocks: exact=257
              ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                    Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.955 ms
Execution Time: 3.276 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=1500 loops=1)
        ->  Seq Scan on listings (actual rows=1500 loops=1)
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%district 51%'::text) OR ('district 51'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''district'' & ''51'''::tsquery)))
Planning Time: 0.936 ms
Execution Time: 10.810 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Result (actual rows=51 loops=1)
        ->  Sort (actual rows=51 loops=1)
              Sort Key: (((round(('60'::double precision * GREATEST(word_similarity('district 51'::text, search_text), word_similarity('district 51'::text, title)))))::integer + (2 * cardinality(checks)))) DESC, id DESC
              Sort Method: top-N heapsort  Memory: 70kB
              ->  Seq Scan on listings (actual rows=9700 loops=1)
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND (id <> ALL ('{<ids>}'::uuid[])) AND ((search_text ~~* '%district 51%'::text) OR ('district 51'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''district'' & ''51'''::tsquery)))
                    Rows Removed by Filter: 300
Planning Time: 1.059 ms
Execution Time: 146.031 ms
```

```
Bitmap Heap Scan on listings (actual rows=51 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text) AND ((search_text ~~* '%district 51%'::text) OR ('district 51'::text <% search_text) OR (to_tsvector('english'::regconfig, ((title || ' '::text) || COALESCE(description, ''::text))) @@ '''district'' & ''51'''::tsquery)))
  Heap Blocks: exact=51
  ->  Bitmap Index Scan on listings_pkey (actual rows=51 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 1.466 ms
Execution Time: 1.378 ms
```

## inside a map box

`GET /v1/search?limit=50&bbox=3,6.45,3.1,6.55`

```
Limit (actual rows=8 loops=1)
  ->  Sort (actual rows=8 loops=1)
        Sort Key: (md5(((id)::text || '8a6ff23b'::text)))
        Sort Method: quicksort  Memory: 26kB
        ->  Bitmap Heap Scan on listings (actual rows=8 loops=1)
              Recheck Cond: ((public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography) AND (status = 'live'::text) AND (id = ANY ('{<ids>}'::uuid[])))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (st_x((public_pin)::geometry) >= '3.6'::double precision) AND (st_x((public_pin)::geometry) <= '3.7'::double precision) AND (st_y((public_pin)::geometry) >= '6.45'::double precision) AND (st_y((public_pin)::geometry) <= '6.55'::double precision))
              Rows Removed by Filter: 4
              Heap Blocks: exact=11
              ->  BitmapAnd (actual rows=0 loops=1)
                    ->  Bitmap Index Scan on listings_geo (actual rows=479 loops=1)
                          Index Cond: (public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography)
                    ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                          Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 1.621 ms
Execution Time: 0.687 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=40 loops=1)
        ->  Bitmap Heap Scan on listings (actual rows=40 loops=1)
              Recheck Cond: ((public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography) AND (status = 'live'::text))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (st_x((public_pin)::geometry) >= '3.6'::double precision) AND (st_x((public_pin)::geometry) <= '3.7'::double precision) AND (st_y((public_pin)::geometry) >= '6.45'::double precision) AND (st_y((public_pin)::geometry) <= '6.55'::double precision))
              Rows Removed by Filter: 18
              Heap Blocks: exact=23
              ->  Bitmap Index Scan on listings_geo (actual rows=479 loops=1)
                    Index Cond: (public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography)
Planning Time: 1.313 ms
Execution Time: 0.279 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Result (actual rows=51 loops=1)
        ->  Sort (actual rows=51 loops=1)
              Sort Key: refreshed_at DESC, id DESC
              Sort Method: top-N heapsort  Memory: 44kB
              ->  Bitmap Heap Scan on listings (actual rows=322 loops=1)
                    Recheck Cond: ((public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography) AND (status = 'live'::text))
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (st_x((public_pin)::geometry) >= '3.6'::double precision) AND (st_x((public_pin)::geometry) <= '3.7'::double precision) AND (st_y((public_pin)::geometry) >= '6.45'::double precision) AND (st_y((public_pin)::geometry) <= '6.55'::double precision) AND (id <> ALL ('{<ids>}'::uuid[])))
                    Rows Removed by Filter: 157
                    Heap Blocks: exact=161
                    ->  Bitmap Index Scan on listings_geo (actual rows=479 loops=1)
                          Index Cond: (public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography)
Planning Time: 1.203 ms
Execution Time: 1.447 ms
```

```
Bitmap Heap Scan on listings (actual rows=8 loops=1)
  Recheck Cond: ((public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography) AND (status = 'live'::text) AND (id = ANY ('{<ids>}'::uuid[])))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (st_x((public_pin)::geometry) >= '3.6'::double precision) AND (st_x((public_pin)::geometry) <= '3.7'::double precision) AND (st_y((public_pin)::geometry) >= '6.45'::double precision) AND (st_y((public_pin)::geometry) <= '6.55'::double precision))
  Heap Blocks: exact=8
  ->  BitmapAnd (actual rows=0 loops=1)
        ->  Bitmap Index Scan on listings_geo (actual rows=479 loops=1)
              Index Cond: (public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C403D0AD7A3703D1A40AE47E17A14AE0D403D0AD7A3703D1A40AE47E17A14AE0D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography)
        ->  Bitmap Index Scan on listings_pkey (actual rows=8 loops=1)
              Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 1.292 ms
Execution Time: 0.291 ms
```

## map, a neighbourhood

`GET /v1/search/map?bbox=3,6.45,3.04,6.49`

```
Sort (actual rows=19 loops=1)
  Sort Key: (count(*)) DESC, (min((id)::text))
  Sort Method: quicksort  Memory: 27kB
  ->  GroupAggregate (actual rows=19 loops=1)
        Group Key: (floor((st_x((public_pin)::geometry) / '0.0078125'::double precision))), (floor((st_y((public_pin)::geometry) / '0.0078125'::double precision)))
        ->  Sort (actual rows=46 loops=1)
              Sort Key: (floor((st_x((public_pin)::geometry) / '0.0078125'::double precision))), (floor((st_y((public_pin)::geometry) / '0.0078125'::double precision)))
              Sort Method: quicksort  Memory: 29kB
              ->  Bitmap Heap Scan on listings (actual rows=46 loops=1)
                    Recheck Cond: ((public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C400000000000001A403333333333330D400000000000001A403333333333330D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography) AND (status = 'live'::text))
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (st_x((public_pin)::geometry) >= '3.6'::double precision) AND (st_x((public_pin)::geometry) <= '3.64'::double precision) AND (st_y((public_pin)::geometry) >= '6.45'::double precision) AND (st_y((public_pin)::geometry) <= '6.49'::double precision))
                    Rows Removed by Filter: 71
                    Heap Blocks: exact=68
                    ->  Bitmap Index Scan on listings_geo (actual rows=117 loops=1)
                          Index Cond: (public_pin && '0103000020E61000000100000005000000B91E85EB51B80C40C3F5285C8FC21940B91E85EB51B80C400000000000001A403333333333330D400000000000001A403333333333330D40C3F5285C8FC21940B91E85EB51B80C40C3F5285C8FC21940'::geography)
Planning Time: 1.689 ms
Execution Time: 0.551 ms
```

## map, all of Lagos

`GET /v1/search/map?bbox=2.7,6.3,4.3,6.8&price_mode=total`

```
Sort (actual rows=11 loops=1)
  Sort Key: (count(*)) DESC, (min((id)::text))
  Sort Method: quicksort  Memory: 26kB
  ->  GroupAggregate (actual rows=11 loops=1)
        Group Key: (floor((st_x((public_pin)::geometry) / '0.25'::double precision))), (floor((st_y((public_pin)::geometry) / '0.25'::double precision)))
        ->  Sort (actual rows=10000 loops=1)
              Sort Key: (floor((st_x((public_pin)::geometry) / '0.25'::double precision))), (floor((st_y((public_pin)::geometry) / '0.25'::double precision)))
              Sort Method: quicksort  Memory: 1595kB
              ->  Seq Scan on listings (actual rows=10000 loops=1)
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (public_pin && '0103000020E6100000010000000500000086EB51B81E850540295C8FC2F528194086EB51B81E8505403D0AD7A3703D1B403D0AD7A3703D11403D0AD7A3703D1B403D0AD7A3703D1140295C8FC2F528194086EB51B81E850540295C8FC2F5281940'::geography) AND (status = 'live'::text) AND (st_x((public_pin)::geometry) >= '2.7'::double precision) AND (st_x((public_pin)::geometry) <= '4.3'::double precision) AND (st_y((public_pin)::geometry) >= '6.3'::double precision) AND (st_y((public_pin)::geometry) <= '6.8'::double precision))
Planning Time: 1.666 ms
Execution Time: 26.209 ms
```

## feed

`GET /v1/feed?limit=50`

```
Limit (actual rows=300 loops=1)
  ->  Sort (actual rows=300 loops=1)
        Sort Key: (md5(((id)::text || 'bfb59c45'::text)))
        Sort Method: quicksort  Memory: 64kB
        ->  Bitmap Heap Scan on listings (actual rows=300 loops=1)
              Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
              Heap Blocks: exact=257
              ->  Bitmap Index Scan on listings_pkey (actual rows=300 loops=1)
                    Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.315 ms
Execution Time: 1.705 ms
```

```
Aggregate (actual rows=1 loops=1)
  ->  Limit (actual rows=1500 loops=1)
        ->  Seq Scan on listings (actual rows=1500 loops=1)
              Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
Planning Time: 0.145 ms
Execution Time: 0.882 ms
```

```
Limit (actual rows=51 loops=1)
  ->  Index Scan using listings_live_recent on listings (actual rows=51 loops=1)
        Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> ALL ('{<ids>}'::uuid[])))
        Rows Removed by Filter: 2
Planning Time: 0.433 ms
Execution Time: 0.178 ms
```

```
Bitmap Heap Scan on listings (actual rows=51 loops=1)
  Recheck Cond: (id = ANY ('{<ids>}'::uuid[]))
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = 'live'::text))
  Heap Blocks: exact=50
  ->  Bitmap Index Scan on listings_pkey (actual rows=51 loops=1)
        Index Cond: (id = ANY ('{<ids>}'::uuid[]))
Planning Time: 0.283 ms
Execution Time: 0.284 ms
```

## a home

`GET /v1/homes/<id>`

```
Index Scan using listings_pkey on listings (actual rows=1 loops=1)
  Index Cond: (id = '<id>'::uuid)
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = ANY ('{live,on_hold,unavailable}'::text[])))
Planning Time: 0.300 ms
Execution Time: 0.045 ms
```

```
Index Scan using listings_pkey on listings (actual rows=1 loops=1)
  Index Cond: (id = '<id>'::uuid)
Planning Time: 0.089 ms
Execution Time: 0.041 ms
```

```
Index Scan using listings_pkey on listings (actual rows=1 loops=1)
  Index Cond: (id = '<id>'::uuid)
Planning Time: 0.082 ms
Execution Time: 0.031 ms
```

## similar homes

`GET /v1/homes/<id>/similar`

```
Index Scan using listings_pkey on listings (actual rows=1 loops=1)
  Index Cond: (id = '<id>'::uuid)
  Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (status = ANY ('{live,on_hold,unavailable}'::text[])))
Planning Time: 0.145 ms
Execution Time: 0.033 ms
```

```
Index Scan using listings_pkey on listings (actual rows=1 loops=1)
  Index Cond: (id = '<id>'::uuid)
Planning Time: 0.089 ms
Execution Time: 0.052 ms
```

```
Limit (actual rows=10 loops=1)
  ->  Result (actual rows=10 loops=1)
        ->  Sort (actual rows=10 loops=1)
              Sort Key: ((area_id = '<id>'::uuid)) DESC, (abs((bedrooms - 0))), (abs((annual_rent - '858500000'::bigint))), id DESC
              Sort Method: top-N heapsort  Memory: 29kB
              ->  Bitmap Heap Scan on listings (actual rows=108 loops=1)
                    Recheck Cond: (((area_id = '<id>'::uuid) AND (status = 'live'::text)) OR (st_dwithin(public_pin, '0101000020E61000000564F4C957550940F19EAFDFB4F61940'::geography, '5000'::double precision, true) AND (status = 'live'::text)))
                    Filter: ((deleted_at IS NULL) AND ((early_access_until IS NULL) OR (early_access_until <= '2026-12-14 09:00:00+00'::timestamp with time zone)) AND (id <> '<id>'::uuid) AND (annual_rent >= '600950000'::bigint) AND (annual_rent <= '1116050000'::bigint) AND (bedrooms >= '-1'::integer) AND (bedrooms <= 1) AND ((area_id = '<id>'::uuid) OR st_dwithin(public_pin, '0101000020E61000000564F4C957550940F19EAFDFB4F61940'::geography, '5000'::double precision, true)))
                    Rows Removed by Filter: 328
                    Heap Blocks: exact=278
                    ->  BitmapOr (actual rows=0 loops=1)
                          ->  Bitmap Index Scan on listings_feed (actual rows=167 loops=1)
                                Index Cond: ((area_id = '<id>'::uuid) AND (status = 'live'::text))
                          ->  Bitmap Index Scan on listings_geo (actual rows=275 loops=1)
                                Index Cond: (public_pin && _st_expand('0101000020E61000000564F4C957550940F19EAFDFB4F61940'::geography, '5000'::double precision))
Planning Time: 1.492 ms
Execution Time: 9.710 ms
```
