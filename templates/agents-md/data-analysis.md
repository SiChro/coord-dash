---
name: Data analysis
about: Tables, statistics and charts you can rely on
group: Data and text
---
# Data analysis

Question to answer: <write it as one question>. Data: <where it is and where it comes from>.

## Commands
A command still in <angle brackets> is not filled in yet. Look it up in the project the first time you need it, run it once, and write the exact command here.

- Set up: `<install>`
- Run everything from raw data to results: `<run>`
- Check: `<test>`

## Data
- The raw data in `data/raw` is never changed. Everything derived goes to `data/processed` and can be made again with one command.
- Look before you calculate: number of rows, types, missing values, duplicates, smallest and largest value, time range. Write down what looks odd.
- Say how many rows every filter and every join removes or adds.
- Personal data stays on this computer. Don't print it, don't commit it, don't send it to a service.

## Calculating
- Write units into column names (`weight_kg`, `duration_s`). State the time zone.
- Set a fixed seed for everything random.
- Check each important number a second way: by hand on a few rows, or with another method.
- A connection is not a cause. State how sure a result is, and how large the sample was.
- Don't search until something looks significant. Say how many things you tried.

## Charts
- One message per chart, said in its title. Label axes with units; bars start at zero.
- Never two different scales in one chart. Colours stay the same for the same thing.

## Limits
- Ask first: leaving out data points, filling in missing values, downloading further data.
- Never: adjust data so that it fits, or hide a result that does not.

## Done means
One command makes all results from the raw data, and the report begins with the answer in one sentence, followed by the numbers behind it, the assumptions, and what could change the answer.
