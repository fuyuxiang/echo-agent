# Presentation design guide for `ppt-author`

Read this guide before generating a presentation. Apply the same palette, type hierarchy and layout rules throughout the deck.

## 1. Color palette

- Start with the user’s hexadecimal theme color. Use it for headings and emphasis. For subtitles and accents, use a less saturated version or a nearby hue. Use dark gray (`#333333`) for body text on white or very light gray backgrounds.
- Keep body text contrast at 4.5:1 or higher. Reserve saturated colors for emphasis.
- Use a consistent palette across all slides.

## 2. Layout by slide type

- **Cover.** Use a large title, the date or author as a subtitle, and a theme-colored block or background.
- **Agenda.** List three to six numbered sections.
- **Section divider.** Place a large section title on a theme-colored background.
- **Content.** Use a title and three to five one-line points.
- **Data.** Present metrics in a table or simple graphic.
- **Summary.** Include up to three findings and the next steps.

## 3. Typography

Use 40–44 pt for the cover title, 28–32 pt for slide titles, 18–22 pt for body text and 14 pt for notes. Set line spacing to 1.2–1.5 and leave at least half an inch around the edges. Use Microsoft YaHei for Chinese and Arial for English and numbers.

## 4. Slide count

Reserve one slide each for the cover, agenda and summary. Deduct any section dividers from the remaining count. Split dense content across slides to keep each slide to three to five points.

## 5. Chinese fonts in python-pptx

```python
from pptx.util import Pt
from pptx.dml.color import RGBColor

def style_runs(text_frame, size_pt, hex_color="333333"):
    for paragraph in text_frame.paragraphs:
        for run in paragraph.runs:
            run.font.name = "微软雅黑"
            run.font.size = Pt(size_pt)
            run.font.color.rgb = RGBColor.from_string(hex_color)
```

## 6. Complete example

Replace `THEME_COLOR`, the title and the sample points with the actual content. The example creates a cover, an agenda, a content slide and a summary.

```python
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor

THEME_COLOR = "1F6FEB"  # User theme color, six hex digits without a leading #
prs = Presentation()

# Cover
s = prs.slides.add_slide(prs.slide_layouts[0])
s.shapes.title.text = "Presentation title"
s.placeholders[1].text = "2026-06"
for p in s.shapes.title.text_frame.paragraphs:
    for r in p.runs:
        r.font.name = "微软雅黑"; r.font.size = Pt(40)
        r.font.color.rgb = RGBColor.from_string(THEME_COLOR)

# Agenda
s = prs.slides.add_slide(prs.slide_layouts[1])
s.shapes.title.text = "Agenda"
tf = s.placeholders[1].text_frame
tf.text = "1. Background"
for item in ["2. Current situation", "3. Proposal", "4. Summary"]:
    p = tf.add_paragraph(); p.text = item

# Content slide
s = prs.slides.add_slide(prs.slide_layouts[1])
s.shapes.title.text = "Key points"
tf = s.placeholders[1].text_frame
tf.text = "First point"
for item in ["Second point", "Third point"]:
    p = tf.add_paragraph(); p.text = item
for p in tf.paragraphs:
    for r in p.runs:
        r.font.name = "微软雅黑"; r.font.size = Pt(20)
        r.font.color.rgb = RGBColor.from_string("333333")

# Summary
s = prs.slides.add_slide(prs.slide_layouts[1])
s.shapes.title.text = "Summary"
s.placeholders[1].text_frame.text = "Key findings and next steps"

prs.save("output.pptx")
print("saved: output.pptx")
```

## 7. Constraints

- Use shapes and color blocks by default. Include external images only when the user requests illustrations.
- Avoid unstable advanced features such as complex chart animations in python-pptx.
- Limit each slide to five points.
