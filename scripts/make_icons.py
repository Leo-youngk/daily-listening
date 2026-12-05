"""Export application icons from the user's cleaned, white-background source artwork."""
from pathlib import Path
from PIL import Image
ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / 'public' / 'icons'
source = Image.open(ICONS / 'source-horse.png').convert('RGB')
for name, size in [('horse-v1-32.png',32),('horse-v1-180.png',180),('horse-v1-192.png',192),('horse-v1-512.png',512)]:
    source.resize((size,size), Image.Resampling.LANCZOS).save(ICONS/name,optimize=True)
maskable=Image.new('RGB',(512,512),'white')
maskable.paste(source.resize((410,410),Image.Resampling.LANCZOS),(51,51))
maskable.save(ICONS/'horse-v1-maskable-512.png',optimize=True)
