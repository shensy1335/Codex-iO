"""Update the public 0.2.11/12/31 LaunchAgent in place after explicit consent."""
import os
import plistlib
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import json

FILES = ('windows-host network configure bridge sensevoice bridge-server new-chats operation-store '
         'task-status mac-identity wetype-speech shared-codex mac-outbox '
         'question-replies request-input one-page').split()
MODULES = [name+'.mjs' for name in FILES] + ['manifest.json']
LABEL = 'local.codexio.codex-io-mac'


def validate(home, source):
    root = home/'Library/Application Support/Codex-iO'
    plist = home/'Library/LaunchAgents'/(LABEL+'.plist')
    if not plist.is_file() or root.is_symlink() or plist.is_symlink():
        raise ValueError('未找到通用版启动项，已保留现有安装。')
    config = plistlib.loads(plist.read_bytes())
    args = config.get('ProgramArguments', [])
    if (config.get('Label') != LABEL or '--follow' not in args or '7446' not in args or
            args[:4] != ['/usr/bin/caffeinate','-i',str(root/'node'),str(root/'bridge.mjs')]):
        raise ValueError('服务配置不匹配，已停止升级。')
    manifest = json.loads((root/'manifest.json').read_text())
    if (manifest['package'] != 'com.example.codexio' or
            manifest.get('networkHosts') != [] or
            manifest.get('version') not in ('0.2.11+22','0.2.12+23','0.2.31+42')):
        raise ValueError('仅支持从 0.2.11、0.2.12 或 0.2.31 通用版升级。')
    if not (root/'.bridge/network.json').is_file():
        raise ValueError('缺少原网卡设置。')
    for name in MODULES:
        if not (source/name).is_file() or (root/name).is_symlink():
            raise ValueError('安装文件不完整或路径异常。')
        if name.endswith('.mjs'):
            subprocess.run([str(root/'node'),'--check',str(source/name)], check=True)
    return root, plist


def install(source, root, plist, run, wait=time.sleep):
    domain='gui/'+str(os.getuid())
    job=domain+'/'+LABEL
    run('print',job)
    backup=Path(tempfile.mkdtemp(prefix='before-040-',dir=root))
    print('本次升级的代码备份保存在',backup)
    existing=[name for name in MODULES if (root/name).is_file()]
    for name in existing:
        shutil.copy2(root/name,backup/name)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        temp=Path(tmp)
        for name in MODULES:
            shutil.copyfile(source/name,temp/name)
        run('bootout',job)
        started=False
        try:
            for name in MODULES:
                os.replace(temp/name,root/name)
            run('bootstrap',domain,str(plist))
            started=True
            wait(4)
            if 'state = running' not in run('print',job):
                raise RuntimeError('新服务未正常运行。')
        except Exception:
            if started:
                run('bootout',job)
            for name in MODULES:
                if name in existing:
                    shutil.copy2(backup/name,root/name)
                elif (root/name).exists():
                    (root/name).unlink()
            run('bootstrap',domain,str(plist))
            print('已恢复原桥接代码。')
            raise
    print('桥接已更新。请打开新版控制台并导入新版小程序。')


def launch(*args):
    return subprocess.check_output(['/bin/launchctl',*args],text=True)


if __name__ == '__main__':
    os.umask(0o077)
    source=Path(__file__).resolve().parent.parent
    try:
        root,plist=validate(Path.home(),source)
        if sys.argv[1:] == ['--check-only']:
            print('升级前检查通过。')
        elif not sys.argv[1:]:
            print('升级会重启当前用户的通用版桥接，保留原配对、网卡、语音资源和启动设置。')
            print('请先结束录音，等正在运行或排队的任务完成，并关闭旧控制台。')
            if input('输入 UPDATE 开始升级，直接回车退出 ').strip() == 'UPDATE':
                install(source,root,plist,launch)
        else:
            sys.exit('未知选项')
    except (ValueError,OSError,subprocess.CalledProcessError,RuntimeError) as e:
        sys.exit(str(e))
