# -*- coding: utf-8 -*-
"""按便携实例身份向 DeepSeek Harness 主进程请求退出。"""
import argparse
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import subprocess
import sys

DESKTOP_EXE = 'DeepSeek Harness.exe'
WM_CLOSE = 0x0010
WM_QUERYENDSESSION = 0x0011
WM_ENDSESSION = 0x0016
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258
GW_OWNER = 4
SMTO_BLOCK_ABORT_ERROR = 0x0023
PROCESS_QUERY_AND_WAIT = 0x101000
CHILD_MARKERS = ('--type=', '--expose-internals', '--user-data-dir=', 'runner.js')


def canonical_path(path):
    return Path(path).resolve()


def check_target(exe_arg):
    requested = Path(exe_arg)
    if not requested.is_absolute() or requested.name.casefold() != DESKTOP_EXE.casefold() or requested.parent.name.casefold() != 'app':
        raise ValueError(f'目标须为便携包内 app\\{DESKTOP_EXE} 的绝对路径：{requested}')
    root = canonical_path(requested.parent.parent)
    exe = canonical_path(requested)
    if exe != root / 'app' / DESKTOP_EXE:
        raise ValueError(f'目标 exe 不属于便携实例：{exe}，目标包根：{root}')
    target_home = root / 'home'
    caller_home = os.environ.get('DSH_HOME', '')
    if caller_home:
        identities = f'调用者 DSH_HOME={caller_home}，目标 DSH_HOME={target_home}，目标 exe={exe}'
        try:
            same_home = (Path(caller_home).is_absolute()
                         and Path(caller_home).resolve(strict=True) == target_home
                         and target_home.resolve(strict=True) == target_home)
        except OSError as error:
            raise ValueError(f'无法核验便携实例身份：{identities}（{error}）') from error
        if not same_home:
            raise ValueError(f'拒绝跨实例停止：{identities}。请在独立终端操作目标实例。')
    if not exe.is_file():
        raise ValueError(f'目标 exe 不存在：{exe}')
    return exe


def find_main(exe):
    script = (
        "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; "
        "Get-CimInstance Win32_Process -Filter \"Name = 'DeepSeek Harness.exe'\" | "
        "Select-Object ProcessId,ExecutablePath,CommandLine,"
        "@{Name='Created';Expression={$_.CreationDate.ToFileTimeUtc().ToString()}} | ConvertTo-Json -Compress"
    )
    result = subprocess.run(
        ['powershell', '-NoProfile', '-NonInteractive', '-Command', script],
        capture_output=True, timeout=10,
    )
    if result.returncode:
        raise RuntimeError(f'查询进程失败（{result.returncode}）：{result.stderr.decode(errors="replace").strip()}')
    rows = json.loads(result.stdout.decode('utf-8-sig') or '[]')
    if isinstance(rows, dict):
        rows = [rows]
    matches = []
    for row in rows:
        image = row.get('ExecutablePath')
        command = row.get('CommandLine')
        if image and command and canonical_path(image) == exe and not any(
            marker in command.casefold() for marker in CHILD_MARKERS
        ):
            matches.append(row)
    if len(matches) != 1:
        raise RuntimeError(f'目标主进程数量={len(matches)}，跳过关闭：{[row["ProcessId"] for row in matches]}')
    return matches[0]['ProcessId'], int(matches[0]['Created'])


def bind(dll, name, result, *args):
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = args
    return function


def request_exit(exe, pid, created, allow_end_session):
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    user = ctypes.WinDLL('user32', use_last_error=True)
    dword_ref = ctypes.POINTER(wintypes.DWORD)
    filetime_ref = ctypes.POINTER(wintypes.FILETIME)
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    open_process = bind(kernel, 'OpenProcess', wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    close_handle = bind(kernel, 'CloseHandle', wintypes.BOOL, wintypes.HANDLE)
    wait = bind(kernel, 'WaitForSingleObject', wintypes.DWORD, wintypes.HANDLE, wintypes.DWORD)
    image_name = bind(kernel, 'QueryFullProcessImageNameW', wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, dword_ref)
    process_times = bind(kernel, 'GetProcessTimes', wintypes.BOOL, wintypes.HANDLE, filetime_ref, filetime_ref, filetime_ref, filetime_ref)
    enum_windows = bind(user, 'EnumWindows', wintypes.BOOL, callback, wintypes.LPARAM)
    window_pid = bind(user, 'GetWindowThreadProcessId', wintypes.DWORD, wintypes.HWND, dword_ref)
    get_window = bind(user, 'GetWindow', wintypes.HWND, wintypes.HWND, wintypes.UINT)
    visible = bind(user, 'IsWindowVisible', wintypes.BOOL, wintypes.HWND)
    post = bind(user, 'PostMessageW', wintypes.BOOL, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    send = bind(user, 'SendMessageTimeoutW', wintypes.LPARAM, wintypes.HWND, wintypes.UINT, wintypes.WPARAM,
                wintypes.LPARAM, wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t))

    handle = open_process(PROCESS_QUERY_AND_WAIT, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        image = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(image))
        times = [wintypes.FILETIME() for _ in range(4)]
        if not image_name(handle, 0, image, ctypes.byref(size)) or not process_times(
            handle, *(ctypes.byref(value) for value in times)
        ):
            raise ctypes.WinError(ctypes.get_last_error())
        native_created = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
        # CIM 的创建时间精度为微秒，FILETIME 的计数单位是 100 纳秒。
        if canonical_path(image.value) != exe or native_created // 10 != created // 10:
            raise RuntimeError(f'PID {pid} 的 exe 或创建时间已变化，跳过关闭')
        print(f'已核验主进程 PID={pid}，exe={exe}')

        def exited(timeout=0):
            state = wait(handle, timeout)
            if state not in (WAIT_OBJECT_0, WAIT_TIMEOUT):
                raise ctypes.WinError(ctypes.get_last_error())
            return state == WAIT_OBJECT_0

        def owned(hwnd):
            owner = wintypes.DWORD()
            return not exited() and window_pid(hwnd, ctypes.byref(owner)) and owner.value == pid

        def windows():
            found = []

            @callback
            def collect(hwnd, _):
                # 回调内只记录句柄，发消息前再检查 PID 与进程状态。
                owner = wintypes.DWORD()
                if window_pid(hwnd, ctypes.byref(owner)) and owner.value == pid and not get_window(hwnd, GW_OWNER):
                    found.append(hwnd)
                return True

            if not enum_windows(collect, 0):
                raise ctypes.WinError(ctypes.get_last_error())
            return found

        def message(hwnd, code, value=0):
            reply = ctypes.c_size_t()
            if not owned(hwnd) or not send(hwnd, code, value, 0, SMTO_BLOCK_ABORT_ERROR, 2000, ctypes.byref(reply)):
                return None
            return reply.value

        main_window = next((hwnd for hwnd in windows() if visible(hwnd)), None)
        if main_window is not None and owned(main_window):
            if not post(main_window, WM_CLOSE, 0, 0):
                raise ctypes.WinError(ctypes.get_last_error())
            if exited(3000):
                return True
        if exited():
            return True
        if not allow_end_session:
            return False

        candidates = windows()
        if not candidates:
            return exited()
        queried = []
        for hwnd in candidates:
            if not message(hwnd, WM_QUERYENDSESSION):
                for prior in queried:
                    message(prior, WM_ENDSESSION, 0)
                print('窗口拒绝结束会话、无响应或归属已变化', file=sys.stderr)
                return exited()
            queried.append(hwnd)
        for hwnd in queried:
            if not exited() and message(hwnd, WM_ENDSESSION, 1) is None and not exited():
                print('结束会话消息未完成，继续等待原进程', file=sys.stderr)
        return exited(15000)
    finally:
        close_handle(handle)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('exe', help='便携包 app 目录下桌面 exe 的路径')
    parser.add_argument('--end-session', action='store_true', help='普通关窗未退出时，向已核验窗口请求结束会话，可能跳过 DSH 的退出确认')
    args = parser.parse_args()
    try:
        exe = check_target(args.exe)
        pid, created = find_main(exe)
        if request_exit(exe, pid, created, args.end_session):
            print('原主进程已退出')
            return 0
        print('目标仍在运行，请从该实例托盘选择退出', file=sys.stderr)
        return 2
    except (OSError, RuntimeError, ValueError, TypeError, subprocess.SubprocessError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
