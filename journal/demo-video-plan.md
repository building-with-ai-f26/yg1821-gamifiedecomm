# Product demo video plan (Apple version), Dec 8

This replaces the GlowCart shot list (`build-05-video-shot-list.md`). The story is the same, and only the brand and the details change. GlowCart was a made-up beauty brand. The same plan works for Apple, because the product works the same way for any brand: join a contest, play the AI quiz, climb the leaderboard, win rewards.

| | GlowCart plan (Build 5) | Apple plan (now) |
|---|---|---|
| Brand | GlowCart, India, ₹ | Apple, US, $ |
| Contest shown | GlowCart Winter League | Apple Trivia Live (+ Apple Fan Week) |
| Quiz | 3 brand + 1 industry + 1 general | 3 Apple + 2 tech; 1 easy, 3 medium, 1 hard |
| Sign-in | email link | 4-digit email code; Join starts the quiz |
| Prizes | coins | Free AirPods Pro 2, 20% off, free shipping (top 5) |
| Admin shown | contests, pool | + Questions & stats, currency (USD/GBP/INR) |
| Tests | 20 | 30 |

## What good demo videos do (research)
- **60–90 seconds**, under 3 minutes at most. Viewers drop off with every minute past 60 s. Make a 90 s main cut, with a longer admin walkthrough as a separate video.
- **Problem → solution → outcome**, not a tour of the menu. Show the payoff (winning a reward) in the first 15–30 seconds.
- **1080p or higher**, clean screens, a natural voice.
- **Polished look:** the real app screens sit in phone frames floating at slightly different depths (parallax) over a plain brand-colored background. Simple wireframe sketches explain the idea before the real screens appear. Tools people use: After Effects, Figma (Anima, parallax scroll), or an HTML/CSS stage page recorded as video.

## Style
- Background: Credexon dark navy (#0d0f1e) with the purple accent (#7c5cff); Apple silver and white for the brand moments.
- Device frames: 2–3 phones, each tilted 8–12°, drifting at different speeds (parallax), with real recordings of the live app playing inside.
- Wireframes: white line sketches (boxes and arrows) for the "how it works" beat, which then dissolve into the real screens.
- Captions on screen for each beat (most viewers watch muted), plus a voice-over.

## Script and shots (90 s)

| Time | Visual | Voice-over |
|---|---|---|
| 0:00–0:08 | Black → one phone rises in with the Apple Trivia board; confetti on "#1 · Free AirPods Pro 2" | "Imagine winning free AirPods from a brand you love, just by playing a quick game with friends." |
| 0:08–0:18 | Wireframe: shopper → "buy once" → gone. Text: "Most shoppers never come back." | "Brands spend a fortune winning a customer, and most never come back. Points programs are boring." |
| 0:18–0:28 | Wireframe of 3 steps (Join → Play → Win) morphs into 3 real phone screens, parallax | "Credexon League turns a brand into a game. Shoppers join a contest, play, and win real rewards." |
| 0:28–0:40 | Phone close-up: scan QR → email → 4-digit code → Join → quiz opens | "Sign-in is a four-digit code from your email, no password. Tap Join and the quiz starts." |
| 0:40–0:55 | Quiz: 3 questions with the Apple / Tech and difficulty tags; answers move on by themselves | "AI writes five fresh questions each play, about Apple and tech: easy, medium and hard." |
| 0:55–1:05 | Two phones side by side: the second player's score moves the leaderboard live | "Leaderboards update live. The top five win AirPods, twenty percent off or free shipping." |
| 1:05–1:15 | Phone: Rewards Shop Earn → review, rating, ad; points tick up | "Shoppers also earn points for reviews, ratings, referrals and ads." |
| 1:15–1:25 | Laptop frame: admin launching a contest, Questions & stats, currency USD/GBP/INR | "Brands launch contests in minutes, see every question and how players did, in any currency." |
| 1:25–1:30 | Logo + QR + "credexon-league.onrender.com" | "Credexon League. Turn shoppers into players." |

## How we make it (no new paid tools)
1. **Record clean screen clips** of the live app at phone size (Claude's browser in mobile mode, 2× resolution), one clip per beat, with emails blurred. A demo Apple player plays the quiz; a second session moves the leaderboard.
2. **Build a "stage" page** (`docs/video/stage.html`, plain HTML/CSS): phone and laptop frames, the clips playing inside, parallax motion with CSS 3D transforms, wireframe scenes in SVG, and on-screen captions. Each beat is one timed scene.
3. **Record the stage** at 1920×1080 (or 4K, then downscale) with the same `screencapture` method used for the Build 5 videos.
4. **Voice-over:** Yash records the script (QuickTime → New Audio Recording, a quiet room, phone mic close). A placeholder voice can be made with macOS `say` to time the cut first.
5. **Join it together** with the existing AVFoundation scripts (`compose.swift`), adding an audio track. Optional soft background music (royalty-free only).
6. **Export** 1080p MP4 under 30 MB for the Product Page and the deck, plus a 30 s cut for social.

## Decisions
- Your own voice, or a synthetic placeholder voice for now? (Recommended: your voice; real voices come across as more natural.)
- 90 s main cut, plus a separate admin walkthrough later?
- Background music: yes or no?

Sources: supademo.com/blog/demo-video, ngram.com/blog/saas-demo-video-guide, focusee.imobie.com/product-demo/best-practices-creating-product-demo-videos.htm, codyhouse.co/gem/app-introduction-template, designmodo.com/apple-tv-effect.
