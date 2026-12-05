"""Run after `tauri android init`: pad the activity content by the system bars and the camera cutout.

Without it the pages (the server's own UI) are drawn under the status bar.
"""
import glob
import re

path = glob.glob('src-tauri/gen/android/app/src/main/java/**/MainActivity.kt', recursive=True)[0]
src = open(path).read()
inset = """
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(findViewById(android.R.id.content)) { v, insets ->
            val bars = insets.getInsets(androidx.core.view.WindowInsetsCompat.Type.systemBars() or androidx.core.view.WindowInsetsCompat.Type.displayCutout())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            androidx.core.view.WindowInsetsCompat.CONSUMED
        }
"""
if 'super.onCreate' in src:
    src = re.sub(r'(super\.onCreate\([^)]*\)[^\n]*\n)', lambda m: m.group(1) + inset, src, count=1)
else:
    src = src.rstrip()[:-1] + '    override fun onCreate(savedInstanceState: android.os.Bundle?) {\n        super.onCreate(savedInstanceState)' + inset + '    }\n}\n'
open(path, 'w').write(src)
print(src)
