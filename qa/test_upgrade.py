"""Exercise the distribution upgrade on temporary copies of earlier public tags."""
import json
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE / 'distribution'))
import upgrade


def previous_files(tag):
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=SOURCE)
    files = git('ls-tree', '--name-only', tag).decode().splitlines()
    return {name: git('show', tag + ':' + name)
            for name in upgrade.MODULES if name in files}


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / 'Library/Application Support/Codex-iO'
        self.plist = self.home / 'Library/LaunchAgents' / (upgrade.LABEL + '.plist')
        self.plist.parent.mkdir(parents=True)
        (self.root / '.bridge').mkdir(parents=True)
        (self.root / 'node').symlink_to(shutil.which('node'))
        self.plist.write_bytes(plistlib.dumps(dict(
            Label=upgrade.LABEL,
            ProgramArguments=['/usr/bin/caffeinate', '-i', str(self.root / 'node'),
                              str(self.root / 'bridge.mjs'), '--follow', '--port', '7446'])))
        self.preserved = ['.bridge/network.json', '.bridge/device-marker',
                          '.bridge/outbox/marker', 'sensevoice/marker']
        for name in self.preserved:
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('unchanged')

    def exercise(self, tag, fail):
        old = previous_files(tag)
        for name, data in old.items():
            (self.root / name).write_bytes(data)
        self.assertEqual(upgrade.validate(self.home, SOURCE), (self.root, self.plist))
        calls = []

        def simulate(*args):
            calls.append(args[0])
            if fail and len(calls) == 4:
                return 'state = stopped'
            return 'state = running'

        def run():
            upgrade.install(SOURCE, self.root, self.plist, simulate, lambda _: None)

        if fail:
            with self.assertRaises(RuntimeError):
                run()
        else:
            run()
        self.assertEqual(calls, ['print', 'bootout', 'bootstrap', 'print']
                         + (['bootout', 'bootstrap'] if fail else []))
        backup, = self.root.glob('before-040-*')
        for name in upgrade.MODULES:
            if name in old:
                self.assertEqual((backup / name).read_bytes(), old[name])
            if fail and name not in old:
                self.assertFalse((self.root / name).exists())
            else:
                self.assertEqual((self.root / name).read_bytes(),
                                 old[name] if fail else (SOURCE / name).read_bytes())
        for name in self.preserved:
            self.assertEqual((self.root / name).read_text(), 'unchanged')

    def test_reject_private_or_unknown(self):
        for package, hosts, version in [('private', [], '0.2.31+42'),
                                        ('com.example.codexio', ['127.0.0.1'], '0.2.31+42'),
                                        ('com.example.codexio', [], '0.2.31+43')]:
            with self.subTest(package=package, hosts=hosts, version=version):
                (self.root / 'manifest.json').write_text(json.dumps(dict(
                    package=package, networkHosts=hosts, version=version)))
                with self.assertRaises(ValueError):
                    upgrade.validate(self.home, SOURCE)


for release in ['v0.2.11', 'v0.2.12', 'v0.2.31']:
    for rollback in [False, True]:
        name = 'test_' + ('rollback_' if rollback else 'upgrade_') + release.replace('.', '_')
        setattr(UpgradeTest, name, lambda self, t=release, f=rollback: self.exercise(t, f))

if __name__ == '__main__':
    unittest.main()
