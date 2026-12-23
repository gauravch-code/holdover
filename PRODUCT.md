# Holdover: the product

## Riya's real problem

If Riya's app goes down and an order goes missing, she would have no idea until she got a complaint from a customer like Asha.

When she wakes up, the first thing she needs to know is whether anything was wrong with her app and whether any orders were missed. Then she needs to know which customers are affected and how many events got through.

In the sample night, Holdover worked out which app was down and whether it had accepted each event. It held about 30 events, delivered all but 3 by itself, and made a note of the 3 that Riya needs to review.

## How people solve it today, and what I do differently

Riya could just wait for the services to send the events again. But she doesn't know how long her app will be down, and every service has its own rules. Shopify stops after 4 hours, Stripe stops after 3 days, and GitHub doesn't try again by itself. So it's better to record every request.

Holdover does that. It automatically delivers the events it held, then gives her something like a report of what happened over time.

It suits a business in its starting phase, with a small team. When her app is big and has a lot of requests coming in, she should pick a professional front desk like Hookdeck.

## What I added, and what I rejected

**Added: Replay preview.** If Riya just resent everything, the same order could get fulfilled twice. It's always better to review what happened when the app was down, and then send only what's required. The preview shows which customers and amounts will be sent, and what will be skipped because the app already accepted it.

**Rejected: strict order.** If the app keeps refusing Asha's order, I don't want the queue to get longer while every other customer waits. So Holdover puts that order aside for Riya and carries on.

**Rejected: a login.** Reviewers should experience the product within seconds of opening the link.

## Look and feel

I wanted the main screen to look like a strip recorder, where every trace represents real delivery data.

The AI's first version had cream paper, a bookish font and brick red. I compared it with a second version and chose green chart paper with one large railway signal, because it looks more appealing and is easy on the eyes. Riya may be opening it in the middle of the night. On the chart, red only ever means that something failed.

## What I'd build next

Email alerts, so Riya knows right away when something needs her. Today, alerts only go to Slack or Discord. It's important to reach her fast, because then she can solve any issue faster.

To know it worked, I'd record how quickly each issue is fixed after the email goes out, and check whether customers are still complaining.
