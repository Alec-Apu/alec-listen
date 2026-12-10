"""Apply the optional-field compatibility fix to a QQMusicApi source checkout.

Run with its virtualenv Python: python fix_qq_search.py /opt/qqmusic-api
The original model is backed up once. No accounts or credentials are modified.
"""
from pathlib import Path
import re
import sys
import shutil

root = Path(sys.argv[1]).resolve()
model = root / 'qqmusic_api/models/search.py'
text = model.read_text(encoding='utf-8')
backup = model.with_suffix('.py.before-search-fix')
if not backup.exists():
    shutil.copy2(model, backup)
start = text.index('class SongSearch(')
end = text.index('\nclass AlbumSearch(', start)
block = text[start:end]
# Only optional search metadata receives defaults. Core IDs, singers, album,
# file and playback permissions retain their original validation.
for name in ['search_title', 'title_main', 'title_extra', 'fav_show', 'desc', 'desc_icon', 'hotness_desc', 'content']:
    block = re.sub(rf'^(    {name}: str)$', r'\1 = ""', block, flags=re.M)
for name in ['hotness', 'relatedword_group']:
    block = block.replace(f'{name}: dict[str, Any] = Field()', f'{name}: dict[str, Any] = Field(default_factory=dict)')
block = block.replace('vec_hotness: list[dict[str, Any]] = Field()', 'vec_hotness: list[dict[str, Any]] = Field(default_factory=list)')
block = re.sub(r'^(    protect: int)$', r'\1 = 0', block, flags=re.M)
if '    isonly: int = 0' not in block:
    defaults = '\n'.join('    '+name+': int = 0' for name in ['isonly','language','genre','index_cd','index_album','status','bpm','ov','sa'])
    block += '\n'+defaults+'\n    es: str = ""\n'
text = text[:start]+block+text[end:]
start = text.index('class SearchSelector(')
end = text.index('\nclass SearchByTypeResponse(', start)
block = text[start:end]
block = re.sub(r'^(    (?:id|type): int)$', r'\1 = 0', block, flags=re.M)
text = text[:start]+block+text[end:]
start = text.index('class SearchByTypeResponse(')
end = text.index('\nclass GeneralSearchResponse(', start)
block = text[start:end]
block = re.sub(r'(    (?:song|singer|album|songlist|user|audio_alum|mv): .* = Field\(\n)(?!        default_factory)', r'\1        default_factory=list,\n', block)
text = text[:start]+block+text[end:]
compile(text,str(model),'exec')
model.write_text(text,encoding='utf-8')
print('Applied QQ search optional-field compatibility patch; original preserved:',backup)
