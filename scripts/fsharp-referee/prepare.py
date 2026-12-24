"""prepare.py REPOS OUT: lay out each .fsproj under REPOS as OUT/<repo>__<project>, with order.txt
listing its files in compile order. Files are copied, nothing in REPOS is run. Use `python3 -I`."""
import glob
import os
import re
import shutil
import sys

repos, out = sys.argv[1:3]
for project in sorted(glob.glob(repos + '/**/*.fsproj', recursive=True)):
    folder = os.path.dirname(project)
    text = re.sub(r'<!--.*?-->', '', open(project, encoding='utf-8-sig').read(), flags=re.S)
    listed = [i.replace('\\', '/') for i in re.findall(r'<Compile\s+Include="([^"]+)"', text)]
    files = [i for i in listed if i.endswith(('.fs', '.fsi')) and not i.startswith(('..', '/')) and '$' not in i and os.path.exists(os.path.join(folder, i))]
    if not any(i.endswith('.fs') for i in files):
        continue
    name = os.path.relpath(project, repos).split('/')[0] + '__' + os.path.basename(project)[:-len('.fsproj')]
    target = os.path.join(out, name)
    shutil.rmtree(target, ignore_errors=True)
    for i in files:
        os.makedirs(os.path.dirname(os.path.join(target, i)), exist_ok=True)
        shutil.copy(os.path.join(folder, i), os.path.join(target, i))
    shutil.copy(project, target)
    with open(os.path.join(target, 'order.txt'), 'w') as order:
        order.write('\n'.join(files) + '\n')
    print(name, len(files))
