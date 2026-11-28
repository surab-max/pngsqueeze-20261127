# pngsqueeze-20261127 — build report

Competition: `png-squeeze-01-run-20261127` (make.fun). Entry: lossless PNG
optimizer in pure TypeScript on Node built-ins only (`main.ts`, 680 lines).

## Deploy key (.pub line — give this to Harbor to add to surab-max/pngsqueeze-20261127)

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICx950ZhCWLRJsPJdg0MNMazlmOe4rXEQw7ETXNc3go3 makefun-pngsqueeze
```

Private key: `~/.ssh/id_ed25519_pngsqueeze` (never printed, never committed).

## What the program does

1. Decodes the stored RGBA PNG to raw pixels.
2. Form selection (same family as the kit's scale screen): palette (count order
   and luminance order) when ≤ 256 colours; grey / grey+alpha / RGB / RGBA
   otherwise; single-transparent-value tRNS key where exact.
3. Filter selection per row: `minsum` and `brute` (per-row best by actual
   deflate size after the previous 32 KiB, as in the kit's scale) for channel
   forms; `0` and `minsum` for palette forms. Candidates screened by zlib
   level 6.
4. DEFLATE written here: greedy-lazy LZ77 (hash chains, 4096 candidates,
   nearest-good-enough chain cut at length 32) with **profit-based** match
   selection — a match is taken only when its bit profit beats emitting
   literals, with the per-image literal cost set to the order-0 entropy of
   the filtered bytes — then dynamic Huffman blocks (200 KB input blocks,
   length-limited codes, fixed-Huffman fallback per block). The stream is
   kept only when it beats zlib level 9 on the same data.
5. Deterministic: no clock, no environment, no randomness; all budgets are
   fixed work counts.

## Scores (kit scorer, exact pixels on every instance, 8/8 answered)

Practice set (kit `practice/`), baseline = house fixed-paeth 1.0.0:

| inst | theme | baseline bytes | baseline pts | mine bytes | mine pts |
|------|-------|---------------:|-------------:|-----------:|---------:|
| i001 | flat  | 25,099 | 98.2 | 12,348 | 725.7 |
| i002 | rich  | 59,994 | 607.0 | 50,611 | 720.6 |
| i003 | alpha | 107,297 | 670.3 | 103,855 | 691.6 |
| i004 | grey  | 159,860 | 369.1 | 105,454 | 697.2 |
| i005 | flat  | 30,157 | 256.4 | 16,457 | 745.6 |
| i006 | rich  | 203,550 | 601.0 | 176,894 | 696.9 |
| i007 | alpha | 78,176 | 522.6 | 60,890 | 701.9 |
| i008 | grey  | 44,018 | 238.6 | 24,568 | 722.3 |
| **total** | | | **420,399** | | **712,725** |

Official `grade-local --driver process`: score **712,725**, passed 8/8,
entry size 33,935 bytes, L1 regrade reproduced byte for byte,
`result_sha256 a499294715af6b293792d2a91c26f62d25c0653ef77fb18f6a6eb4c086ac0177`.

Extra sets drawn with the kit generator (fresh random seeds, same themes):

| set | mine total | baseline total |
|-----|-----------:|---------------:|
| gen1 (seed e521725e…) | 708,623 | 393,805 |
| gen2 (fresh seed) | 722,348 | — |

## Determinism

Two consecutive runs on the practice set: `diff -r` identical, byte for byte.
`grade-local` L1 regrade also reproduced byte for byte.

## Timing (practice set, this VM, single thread)

Total run ≈ 19–25 s wall (limit 60 s; the grader has 1 CPU, so keep margin).

| inst | colour type | screen (filter+screen) | deflate |
|------|------------:|-----------------------:|--------:|
| i001 | 3 | 93 ms | 471 ms |
| i002 | 2 | 627 ms | 1,079 ms |
| i003 | 6 | 846 ms | 3,811 ms |
| i004 | 0 | 1,004 ms | 2,435 ms |
| i005 | 3 | 138 ms | 675 ms |
| i006 | 2 | 996 ms | 3,876 ms |
| i007 | 6 | 701 ms | 2,327 ms |
| i008 | 0 | 546 ms | 893 ms |

Screening ≈ 5.0 s, DEFLATE ≈ 14.6 s, decode/forms ≈ 1 s.

## What I tried and dropped (measured, not guessed)

- Brute filter for palette forms: never won screening; dropped (saves ~2 s).
- `pairs` filter heuristic: won zlib-6 screening on i006 but my encoder did
  worse on it — screening by zlib 6 mis-ranks vs my encoder; dropped.
- Block sizes 50 KB / 100 KB / 1 MB: within ±500 points; kept 200 KB.
- Chain 2048 instead of 4096: −10k points; kept 4096.
- Two-pass re-parse with real Huffman costs as the match model: +2.7k on
  practice, +8k on gen1, but runtime 36.5 s — too close to the 60 s wall
  for an unknown grader CPU; dropped. Pass 2 without lazy matching scored
  worse than one pass (704k).
- Fixed literal cost 5/6/7/8 in the profit model: 6 best; replaced by the
  per-image entropy estimate (+0.6k practice, +2.6k gen1).

## What I would still improve with more time

- Optimal-parsing (DP) DEFLATE instead of greedy-lazy: the reference's edge
  is ~10–15% on rich/alpha images; a DP pass is likely too slow in JS for
  15 MB in 60 s, but a DP restricted to short windows or a hybrid
  (DP only where the greedy parse looks weak) could close part of the gap.
- Screen filter strategies with my own encoder instead of zlib 6 (the two
  rank differently), at least for the top two candidates.
- Adaptive block splitting (split where symbol statistics change) instead
  of fixed 200 KB blocks.
- A second cost-model iteration done cheaply: estimate length/dist code
  lengths from the first parse's frequencies without a full second parse.

## Git

- HEAD at report time: see `git log` (main.ts commit `447378b`, plus this
  report commit).
- Repo: `~/workspace/makefun/pngsqueeze-build/` (63,571 bytes total;
  graded entry size 33,935 bytes — starter files count 0).
- Intended GitHub repo: `surab-max/pngsqueeze-20261127` (Harbor creates it;
  I did not create any repo). Awaiting REPO_READY before push/submit.
