---
title: Give an AI agent your spreadsheets, PDFs and photos
seoTitle: "AI agent for Excel, CSV and PDF files: 12 jobs tested"
description: "What an AI agent does with CSV files, Excel workbooks, PDFs and photos: 12 jobs checked against known answers, with sample prompts and four ways to check."
date: 2026-11-14
category: Guides
image: /blog/images/csv-to-chart-by-ai-agent.png
imageAlt: "A bar chart an AI agent made from a CSV: squirrel sightings per day in October 2018, split into morning and afternoon, with a number on every bar"
related: screenshot-ai-agent-mac, ai-agents-google-docs-sheets-slides, ramp-ai-agent-month-end
---

**An AI agent for Excel, CSV and PDF files can do more than answer questions about them. OpenTeam's self-hosted AI agents open the file with code on their own computer, work through every row, and send back a finished workbook, chart or list. We gave them 12 jobs with known answers to see how far to trust the results.**

OpenTeam is our product, so weigh our view accordingly. We worked out every answer in our own code first, then compared. The squirrel census, the park report and the wildlife photos are real public data. The timesheet, invoices, price list and receipt are samples we made.

## AI agent for Excel, CSV and PDF files: 12 jobs, timed

Each job went to a new bot three times, as an ordinary message with the files attached. Time is the middle of the three runs, from sending the message to the last reply. Cost is the average charge from the model provider, using the model we had connected.

| Job | What came back | Time | Cost |
|---|---|---|---|
| Count 3,023 rows by category | All four totals | 15 s | $0.05 |
| Busiest day and weekend share | Saturday, October 13; 53.3% | 29 s | $0.10 |
| Find duplicate IDs | Five pairs, with row numbers | 58 s | $0.14 |
| Match two CSV files | 102 matches, 3 wrong counts found | 64 s | $0.14 |
| Find a number in a 68-page PDF | $628,956,000, on page 38 | 17 s | $0.05 |
| Turn a PDF table into Excel | 55 rows, a live formula in each | 76 s | $0.19 |
| Read a receipt image | Subtotal, and an item charged twice | 8 s | $0.03 |
| Total invoices with mixed dates | Pounds and euros to the cent | 37 s | $0.11 |
| Draw a chart from a CSV | A slide-ready PNG, 22 bars | 48 s | $0.10 |
| Build a payroll workbook | Live formulas, $11,207.20 total | 49 s | $0.06 |
| Check an order against a price list | Five wrong prices, $44.60 owed | 58 s | $0.14 |
| Sort 20 photos | All 20 in the right group | 78 s | $0.08 |

Half the runs finished in under 49 seconds, and they cost about ten cents each.

## How to give an AI agent files

Drop them on the conversation in the desktop app, or tap **+** on iPhone or iPad and choose **Camera**, **Photos** or **Files**. One message holds up to 20 attachments. Files and images can be 25 MB each, and videos 200 MB.

Then say what you want back, the way you'd ask a colleague. "Turn Table 6 into an Excel file for me" was enough. Results arrive in the chat as attachments, and you can open most of them there without saving anything first.

![An Excel workbook open in OpenTeam's preview, listing states with their park visits, visitor spending, jobs and labor income.](/blog/images/pdf-table-to-excel-preview.png "This table was printed across three pages of a PDF. All 55 rows matched the report. Image: OpenTeam.")

The preview has a message box, so you can look at a column and ask about it without going back to the chat. On iPhone, a CSV opens as a grid that keeps its header row in view while you scroll. [The files guide](/docs/usage/files) covers the other types.

It works because each bot has [a computer of its own](/blog/ai-agent-own-computer). When you send a spreadsheet, the bot can write a short program and run it over every row. That's a different thing from a model reading part of the file and estimating the rest.

## Analyze a CSV file with AI

Our test file was the [2018 Central Park Squirrel Census](https://data.cityofnewyork.us/d/vfnx-vebw) from NYC Open Data: 3,023 sightings, 31 columns, and a few traps. Dates are written as 10142018, with no separators. Fifty-five rows have no fur color. Five squirrel IDs appear twice.

The bots read the dates correctly, counted the blanks as blanks, and didn't delete anything. On the duplicates, one wrote:

> Don't delete either row from any pair without checking the original sighting records. All other fields match, but each pair records two different locations, and the CSV doesn't show which location to keep.

That's the right call, and it's better than a tidy file with five rows missing.

We also asked for a chart.

![A bar chart of squirrel sightings per day in October 2018, with morning and afternoon bars, a number on each, and shaded days that have no records.](/blog/images/csv-to-chart-by-ai-agent.png "Made by the bot from the CSV. We compared all 22 bars with our own counts, and every one matched. The four shaded days have no records. Image: made by an OpenTeam bot.")

Charts and pictures a bot sends also collect in the conversation's **Library** on desktop, so you can find this one again without scrolling.

Joining files is where spreadsheets get slow by hand. A second file, [one row per counting visit](https://data.cityofnewyork.us/d/ej9h-v6g2), writes one square of the park as "9I" where the first says "09I". A plain lookup misses nine squirrels there. The bots spotted it, matched the two labels, and said so.

## Get numbers out of a PDF

Reports hide their best data in tables. We used the National Park Service's [2024 visitor spending report](https://www.nps.gov/nature/customcf/NPS_Data_Visualization/docs/NPS_2024_Visitor_Spending_Effects.pdf), which runs to 68 pages, and asked one question about Yosemite.

![A chat where the bot answers that Yosemite visitors spent $628,956,000 and supported 6,107 jobs, citing page 38. Below it, the same PDF open at that page, with the Yosemite row showing $628,956 and 6,107.](/blog/images/ask-ai-agent-about-pdf.png "The table prints spending in thousands. The bot converted it, and it gave both page numbers: 38 as printed, 46 in the viewer. Image: OpenTeam.")

Asking for the page number costs you nothing and turns a claim into something you can check in ten seconds. Make it a habit with any PDF.

Images of paper work too. Our sample hardware-store receipt was tilted, slightly blurred and unevenly lit, the way a phone photo usually is. The bots read the $123.26 subtotal, picked out the two items over $20, and noticed the masking tape had been rung up twice.

## Build an Excel workbook with live formulas

For payroll we attached two CSV files, 50 shifts and five hourly rates, and wrote this:

> Build an Excel workbook from this timesheet and the pay rates: hours and pay per person per week, with anything over 40 hours in a week paid at time and a half, and a grand total. Use live formulas so I can change a rate or a shift and have everything update.

The last sentence is the important one. Without it, you might get a sheet of finished numbers that can't be updated. With it, every workbook we got back held a sheet for shifts, a sheet for rates and a summary that calculates from both.

The trickiest job used two file types. We attached an Excel order list and a supplier's PDF price list, and planted five wrong prices among 60 lines. Add "Open the workbook with Python" to a message like this, as we did for the table above. All three bots found all five, including one that was in our favor, and worked out the net $44.60. In an earlier run, one also pointed out two identical lines for maple syrup and suggested checking for a double delivery. We hadn't planned that one. The repeat really was in our sample file.

## Send 20 photos at once

Twenty is the limit for one message, so we sent 20 public-domain wildlife photos from US national wildlife refuges and other public agencies, named like camera files.

![A message with 20 wildlife photos attached, asking to sort them into five groups. The bot replies with the count for each group and attaches a CSV.](/blog/images/twenty-photos-sorted-by-ai-agent.png "All 20 went into the right group. The bot wrote \"likely\" next to species it couldn't be sure of. Photos: public domain, via Wikimedia Commons. Image: OpenTeam.")

The same request works for product shots, whiteboards or a folder of receipts. Ask for a CSV with one row per photo, so you can spot-check the ones you know.

## How to check the numbers an AI agent gives you

You don't need to redo the work. Four quick checks catch most mistakes.

1. **Compare the row count.** Ask how many rows it read. In our file, `=COUNTA(C:C)-1` gives 3,023. If the bot's number is lower, it missed some.
2. **Recalculate one figure.** Pick one and do it in your spreadsheet app. `=COUNTIF(I:I,"Gray")` gives 2,473, the bot's answer exactly.
3. **Change an input.** In a workbook, edit one cell and watch the total.
4. **Ask what it assumed.** "How did you read the dates, and did you leave anything out?" In our invoice file, reading 03/10 as March 10 would have cut the October total in pounds by about £14,000.

![A diagram of a formula check: raising one hourly rate from $31 to $32 should move the grand total from $11,207.20 to $11,287.95, an increase of $80.75.](/blog/images/check-excel-live-formulas.png "We ran this check on a workbook a bot sent back. The total moved by exactly the amount we'd worked out by hand. Diagram: OpenTeam.")

For payroll, tax or anything you'll pay or bill from, do all four, and have the person who normally signs it off look at it too.

One more habit helps with public data. If your file is a copy of something published, a bot may look up the official version as well. Add "use only the attached file" when yours is the one that counts.

## Where your files go

Attachments are stored on your OpenTeam server. The bot can also save its work in a folder called `/workspace`, which every bot on your server shares and which survives restarts. That's handy when one bot cleans the data and another writes the report, and a reason not to leave files there that some bots shouldn't use.

What the bot reads goes to the model provider you connected. For records that have to stay in the building, [connect a model running on your own hardware](/blog/ai-agents-local-models). If the spreadsheet lives in Google Drive, you can [connect Sheets](/blog/ai-agents-google-docs-sheets-slides) and skip the download.

## FAQ

### Can AI read Excel files?

Yes. An agent can open every sheet in an .xlsx file, read the formulas as well as the values, and save a new workbook. A CSV is the simplest format if you only need the rows.

### What is the best way to have AI analyze a spreadsheet?

Attach the file, say what each column means if the names are unclear, and ask for the result you want to end up with. Then ask for the row count and check one number yourself.

### Can AI extract a table from a PDF into Excel?

Yes. Name the table or the page, and say which columns you'd like added. Ours came back with 55 of 55 rows matching the report each time.

### How many files can I give an AI agent at once?

In OpenTeam, up to 20 in one message, and you can send more in the next. For hundreds, ask the bot to fetch them from a shared folder or a connected service.

### Will an AI agent change my original file?

Attaching a file sends a copy, so the one on your computer stays as it was. The bot works on its copy and sends back a new file.

## Try OpenTeam

That spreadsheet you've been putting off makes a good first message. One command installs OpenTeam on a computer you control, and it's free and open source.

```sh
curl -fsSL https://openteam.so/install | sh
```
