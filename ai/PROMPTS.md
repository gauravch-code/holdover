# How I worked with AI

The prompts are pasted as I sent them. "…" means I left some out here. The full versions are in `/ai/sessions`.

## The prompt that shaped the product most

The AI asked which look the product should have, and gave me three options. I answered:

> The design direction I'd actually build
> I'd borrow one thing from each.
> - Strip recorder for the main experience. Every trace represents real delivery data.
> - Incident report for the headline and explanation. Riya understands what happened within five seconds.
> - Signal box for the routing configuration screen, where the railway metaphor makes sense.
>
> The extra feature I'd add
> Replay preview. Before resending anything, show exactly which deliveries will be attempted and which successful destinations will be skipped. Preserve original event IDs so receiving applications can deduplicate.

When I went through the three options, I decided to use a little bit of all of them. The strip recorder became the main screen, the incident report became the headline, and the signal box became the page where you choose which service sends to which app.

## A time the AI was wrong

> Fix and deploy

It was a silly bug: the page showed when the order arrived, not when it was refused. All the tests passed, so they didn't catch it. It came out while going through the live page with the AI, when two times for the same order didn't match.

I told it to fix the bug and put the fix live, and it added a test too (commit `aa8cb15`). Now I don't rely on tests alone. I look at the real page too.

## A prompt that failed, and how I rewrote it

First I described the look in words:

> Visually, I'd go with warm paper, ink-black typography, fine measurement grids, restrained vermilion for failures and deep green for recovery. Something between a precision instrument and an editorial publication.

The AI followed it, but the result looked like many other AI-made pages. So I asked to see two versions:

> go, do all three and show me both versions. I need you to make this better while following all the points, We wanna try and get all the reward points and lets avoid all the markdown ones as much as tyou can.

It's easier to choose when you can see both versions. I picked the green one (commit `960f4d1`).

## A decision I made against the AI's suggestion

The AI recommended using the strip recorder on its own:

> Strip recorder (Recommended)

I decided to use a little bit of all three options instead, and gave each one its own job: the recorder shows what happened, the headline explains it in seconds, and the signal box is for choosing where events go. My prompt is the first one on this page.

## Tools, models and setup

- **Claude Code**, in the desktop app, with **Claude Opus 5.6**. It wrote the code and the tests, and deployed the site.
- **Its built-in browser**, to check the real pages, and **web search**, to read how Stripe, Shopify, GitHub and other webhook tools work.
- **No rules file and no skills.** The AI kept a short memory note of my design decisions, so it wouldn't lose them in a long session.
- **For the documents**, the AI asked me questions one at a time. I answered, and it put my answers together.
- **No Paxel report.** It is optional, and I chose to skip it.
