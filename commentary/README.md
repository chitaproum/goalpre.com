# Analyst commentary for weekly previews

Every week GoalPre builds statistical preview pages for the top trend matches
(generate_previews.py). For each preview a stub file `commentary/<preview-slug>.txt`
is created automatically.

To add your own analysis, open the stub and:

1. Put your name after `author:` exactly as in authors.json (Adrian, Boiko, Daniel or Micini).
2. Write 2-4 paragraphs of your own view under the comment lines. Separate paragraphs
   with a blank line. Lines starting with `#` are ignored.
3. Save/commit. At the next data update the preview shows
   "Analysis by <name>, Expert Analysis" with your commentary.

Previews without commentary are published as "Automated statistical preview" with no
personal byline. Only put your name on text you actually wrote or reviewed.
