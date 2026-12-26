---
name: appearance
summary: Change how the application looks: light or dark mode (night theme), interface size and font size, page background color, header color, accent color; reset to defaults.
keywords: dark mode, light mode, night theme, dark theme, bright, theme, appearance, interface size, zoom, bigger text, smaller text, font size, background color, header color, navbar color, accent color, primary color, colors, reset appearance; тёмная тема, светлая тема, ночной режим, тёмный режим, размер интерфейса, размер шрифта, крупнее, мельче, цвет фона, цвет шапки, цвет заголовка, акцентный цвет, сбросить оформление; chế độ tối, nền tối, nền sáng, giao diện tối, giao diện sáng, đổi màu nền, màu header, màu thanh tiêu đề, cỡ chữ, phóng to, thu nhỏ, kích thước giao diện, màu chủ đạo, đặt lại giao diện
---
These commands change the browser UI of the person you are talking to; they apply at once and are remembered.
Colors: #rrggbb or an English CSS color name (navy, teal, orange...). Translate other languages ("xanh dương" -> blue) yourself. `reset` returns that color to the default.
Text color follows the background automatically, so dark backgrounds stay readable.
Interface size is a percentage between 70 and 160 (100 = normal). `+10` / `-10` change it relative to the current size.
"Make it darker/brighter" about the whole app means `appearance theme dark|light`. Ask nothing: just do it and say what you changed.
Examples:
  appearance theme dark
  appearance font 120
  appearance header teal
  appearance background #101820
