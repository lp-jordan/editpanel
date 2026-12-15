#!/usr/bin/env python3
"""Build's multicam check (headless_media.compare) on the way Resolve really exports clips:
an MP4 as <asset-clip>, an MXF wrapped in <clip><video offset=file timecode>. Plain Python 3, no Resolve."""
import os

CT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cut_through")
src = os.path.join(CT, "headless_media.py")
g = {"__name__": "test", "__file__": src, "LABEL": "t", "OUT_DIR": "."}
exec(open(src, encoding="utf-8").read().split("\ntry:\n    main()")[0], g)      # its functions, without running it

XML = """<fcpxml version="1.10"><resources>
<format id="r0" frameDuration="1001/24000s"/>
<media name="MC" id="r6"><multicam tcFormat="NDF" tcStart="410018609/12000s" format="r0">
 <mc-angle name="Camera 4" angleID="a"><gap offset="0/1s" name="Gap" duration="1001/800s" start="3600/1s"/>
  <asset-clip offset="1001/800s" name="C.MP4" ref="r2" duration="657657/1000s" start="51254203/1500s"><adjust-transform scale="1 1"/></asset-clip></mc-angle>
 <mc-angle name="Camera 1" angleID="b"><gap offset="0/1s" name="Gap" duration="17017/12000s" start="3600/1s"/>
  <clip offset="17017/12000s" name="A.MXF" duration="197197/300s" start="68339271/2000s">
   <video offset="68339271/2000s" ref="r3" duration="197197/300s" start="68339271/2000s">
    <audio lane="-1" offset="68339271/2000s" ref="r3" duration="197197/300s" start="68339271/2000s"/></video></clip></mc-angle>
</multicam></media></resources></fcpxml>"""
DAY = {"frame_sec": [1001, 24000], "tc_start_sec": 34168.21741666667, "length_sec": 658.90825,
       "angles": ["Camera 1", "Camera 2", "Camera 4"], "punch": {"angle": "Camera 2", "of": "Camera 1"}}

assert g["compare"](XML, "MC", DAY) == [], g["compare"](XML, "MC", DAY)
print("✓ an MXF's file timecode isn't read as a length")
bad = g["compare"](XML, "MC", {**DAY, "length_sec": 600.0})
assert len(bad) == 1 and bad[0].startswith("length 658.91s"), bad
bad = g["compare"](XML, "MC", {**DAY, "angles": ["Camera 1", "Camera 3", "Camera 4"]})
assert len(bad) == 1 and bad[0].startswith("angles"), bad
print("✓ a multicam that really differs still stops the Build")
