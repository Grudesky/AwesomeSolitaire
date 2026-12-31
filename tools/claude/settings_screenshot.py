"""Retakes the README's Settings screenshot (docs/screenshot-settings.jpg), as a brand-new player sees the screen.

Run it from anywhere after changing how Settings looks: python tools/claude/settings_screenshot.py [output.jpg]
Needs Playwright, Chrome and Pillow.
"""
import asyncio, io, pathlib, sys
from PIL import Image
from playwright.async_api import async_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'docs' / 'screenshot-settings.jpg'
PHONE, SIZE = {'width': 412, 'height': 915}, (540, 1199)   # the phone it pretends to be, and the size of the README's pictures


async def main():
    """opens the game with nothing saved, goes to Settings and saves the picture"""
    async with async_playwright() as p:
        b = await p.chromium.launch(executable_path='/usr/bin/google-chrome')
        pg = await b.new_page(viewport=PHONE, device_scale_factor=2.625, is_mobile=True, has_touch=True)
        await pg.goto((ROOT / 'www' / 'index.html').as_uri() + '#test')
        await pg.wait_for_timeout(2500)   # the splash turns into the menu first
        await pg.evaluate("__T.show('settings')")
        await pg.wait_for_timeout(1000)
        shot = Image.open(io.BytesIO(await pg.screenshot())).convert('RGB').resize(SIZE, Image.LANCZOS)
        shot.save(OUT, quality=88)
        await b.close()
    print('saved', OUT)


asyncio.run(main())
