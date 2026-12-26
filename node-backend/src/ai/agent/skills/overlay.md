---
name: overlay
summary: Put a transparent animated effect over the whole screen that disappears by itself: snow, falling leaves, confetti, fireworks, hearts, rain, stars, fireflies.
keywords: overlay, screen effect, over the whole screen, full screen animation, snow, confetti, fireworks, falling leaves, rain on screen, stars, hearts, particles, celebrate; эффект поверх экрана, на весь экран, снег, конфетти, салют, листопад, звёзды, праздник; hiệu ứng toàn màn hình, tuyết rơi, pháo hoa, confetti, lá rơi, ngôi sao, trái tim bay, ăn mừng
---
The effect covers the whole window, ignores the mouse and removes itself after --ttl seconds (default 15). `overlay off` removes it now.
You write the scene yourself (no templates here). The stage is always 1000 x 1000 units, whatever the screen size:
(0,0) top-left, (500,500) center, (1000,1000) bottom-right. Sizes (r, width, height, fontSize) are in the same units, so r=25 is 2.5% of the screen.
Movements in animation frames (x, y) are in these units too: y: 1000 crosses the whole height.
Choose colors that are visible on the current page background (see "Screen" below when it is given).
Compact scene format (keep it small, 10-30 objects, loop with "iterations":"infinite"):
  {"title":"snow","stage":{"width":1000,"height":1000},"objects":[
    {"type":"circle","x":120,"y":-20,"r":8,"style":{"fill":"#ffffff","opacity":0.9},
     "animations":[{"frames":[{"y":0},{"y":1050,"x":40}],"duration":6000,"delay":300,"iterations":"infinite","easing":"linear"}]}]}
Object types: circle(r) ellipse(rx,ry) rect(width,height) line(x2,y2) polygon(points) path(d) text(text,fontSize) group(children).
style: fill, stroke, strokeWidth, opacity. Frames may set x, y, rotate, scale, opacity, fill. Presets instead of frames: "effect":"spin|pulse|bounce|float|shake|wobble|blink|fade-in|fade-out".
