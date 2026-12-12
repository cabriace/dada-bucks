# Learning section — future direction (recorded 2026-12-10 late)

> **Dec 12, 2026:** 🎓 Learning tab placeholder is LIVE in both views
> (kid: between Savings and Me; parent: between Requests and
> Settings) with a "🎓 Buck Education" Under Construction card
> featuring Buck the piggy-bank mascot (name: Nico's idea, adopted
> by Cesar Dec 12; tab label stays "Learning"). Lessons,
> videos, questions, payouts and badges are NOT built yet.

## Cesar's idea
A **learning section** in Dada Bucks where kids learn financial
responsibility:
- Needs vs wants
- Prioritizing important tasks
- Related lessons (topics TBD)

## Planned workflow
1. Cesar develops the idea and works on the script.
2. He gives the script to NotebookLM to generate the video.
3. He hands the video to Jarvis to add into the web app.

## Decisions
- **Completing a lesson earns Bucks AUTOMATICALLY** (Cesar, 2026-12-11).
  No grown-up approval step. Implied guardrails: one-time payout per
  lesson per child (no farming repeats), completion gated by the
  end-of-lesson questions, paid from the vault like a task.
- Proposed shape (Jarvis, 2026-12-11, awaiting reaction): 🎓 Learn tab
  in kid view; lesson path cards like Savings Achievements (checked
  off green, next highlighted); video + 2–3 tap questions; first
  lessons: needs vs wants → first things first (prioritizing) → saving
  for a goal → how interest grows her piggy bank → earning takes work.
  Hosting: compress + serve with the app if file size allows (free,
  no ads/external links); external embed only if files get huge.

## Open questions for discussion
- **20 DB per lesson** (Cesar, 2026-12-11). Questions: 2–3 at the end,
  not super hard but important; wrong = "Try again!", no penalty.
  Audience ages 5–12: easy enough for 5, not too kiddish for 12.
  First five scripts drafted 2026-12-11 for Cesar to edit:
  ~/workspace/your_files/dada-bucks-lesson-scripts.md (needs vs wants,
  first things first, saving for a goal, interest/piggy bank, earning
  takes work; examples from starter tasks/treats; each has a
  "level up" line for older kids).
- Which pocket the 20 DB pays into under multi-family (active pocket
  vs each family once).
- Video hosting within the free-tier constraint (file size, where the
  video lives — repo/Pages vs external embed; keep everything FREE).
- Lesson topics list + age-appropriateness (Sophia is the first viewer;
  target age 4–10).
- Progress tracking: watched/completed state per child, achievements
  tie-in with Savings Achievements pattern.

## Nico's proposal (via Cesar, 2026-12-11) + Jarvis synthesis
Nico (Cesar's ChatGPT assistant) proposed **"Buck's Knowledge Vault"**:
lessons as a progression system — 20 DB/lesson, season completion
badge, knowledge points from quizzes, application challenges, mascot
"Buck" celebrating milestones with animations, seasons unlocking.
Example achievements: Money Rookie (first lesson), Savings Superstar
(all savings lessons), Budget Boss (budgeting challenge), Knowledge
Legend (full season).
Jarvis synthesis proposed to Cesar: adopt the progression/badges/
seasons/mascot framing, phased — v1: Learn tab, Season 1 = first five
lessons, questions, 20 DB auto, badge path (Money Rookie → Knowledge
Legend), simple celebration. v2: application challenges (real-world
missions, grown-up confirms), more seasons, richer Buck animations.
Caution: knowledge points as a second spendable currency would muddy
the one-currency lesson — keep points as visual XP/progress only, or
skip in favor of badges. **DECISION (Cesar, 2026-12-11): adopt phased**
— badges/seasons in v1, application challenges later. Season 1 = the
five drafted lessons. Badge ladder proposed: Money Rookie (lesson 1)
→ Needs-vs-Wants Pro / Goal Getter (mid-season) → Savings Superstar
(lesson 4) → Knowledge Legend (season complete). Build after
multi-family + migration land (kid view is being reworked there);
Cesar edits scripts → NotebookLM videos in the meantime.

## Video production (updated 2026-12-11)
- Cesar TESTED NotebookLM: "not a good kids video" — rejected.
  His production instructions (bright polished 3D kids' show, Buck =
  friendly piggy-bank mascot, consistent appearance, energetic
  narration, hook→problem→concept→funny twist→challenge→"Make your
  Bucks work for YOU!", 2–3 min, readable on-screen vocab/numbers,
  preserve mechanics) are in thread 2026-12-11 09:23 MST.
- Options researched Dec 11: script-to-cartoon studios (Atlabs —
  consistent cast, 3D cartoon, free start then ~$15–19/mo, cheapest
  plan caps ~2 min; MagicLight ~$7.50–15/mo; CartoonAI pay-per-video),
  clip generators (Kling Elements character refs ~$8.80/mo, Google
  Flow/Veo free daily credits, Hailuo/Runway), template character
  builders (Animaker/Powtoon ~$15–25/mo, Vyond $58+/mo — 2D explainer
  look, manual scene work). Prices volatile; verify before subscribing.
- Jarvis-native pipeline possible: generate Buck character sheet →
  scene clips → TTS narration → stitch/captions with ffmpeg. Free
  within existing tools; character consistency is the risk to test
  with Episode 1 hook first.
- **Episode 1 test cut MADE 2026-12-11** at Cesar's request from
  Nico's Buck reference image (pink pig, navy top hat/gold band,
  round glasses, money-bag backpack, star wand; saved
  academy/buck-reference.jpg): 6 generated scene clips (hook cart,
  rain/no coat, needs-vs-wants sort, shoe gag, needs-first cart,
  confetti sign-off), Buck stayed consistent across all six;
  two-voice TTS narration (Narrator + Buck), title/vocab overlays,
  stitched 51.5s square 720p, 9.7MB:
  ~/workspace/your_files/dada-bucks-academy-ep1-needs-vs-wants.mp4.
  It is a ~1-minute test cut, not the full 2–3 min script. Awaiting
  Cesar/Sophia reaction before producing more episodes or wiring
  into the app.

## Status
Design only. No build until Cesar brings the script/video and the open
questions are settled. Sits alongside MULTI-FAMILY-DESIGN.md in the
roadmap; polish + pending security migration still come first.
