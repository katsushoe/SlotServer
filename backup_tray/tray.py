"""タスクトレイのアイコン（Win32 API を直接使い、追加のライブラリは要らない）"""
import ctypes
import logging
import queue
from ctypes import wintypes as w

log = logging.getLogger('Tray')
user32 = ctypes.WinDLL('user32', use_last_error=True)
shell32 = ctypes.WinDLL('shell32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

WM_DESTROY, WM_CLOSE, WM_CONTEXTMENU, WM_APP = 0x02, 0x10, 0x7B, 0x8000
WM_ICON, WM_RUN, WM_OPEN = WM_APP + 1, WM_APP + 2, WM_APP + 3
NIN_SELECT, NIN_KEYSELECT, NIN_BALLOONUSERCLICK = 0x400, 0x401, 0x405
NIM_ADD, NIM_MODIFY, NIM_DELETE, NIM_SETVERSION = 0, 1, 2, 4
NIF_MESSAGE, NIF_ICON, NIF_TIP, NIF_INFO, NIF_SHOWTIP = 1, 2, 4, 0x10, 0x80
NIIF_INFO, NIIF_ERROR = 1, 3
LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM)


class WNDCLASS(ctypes.Structure):
    _fields_ = [('style', w.UINT), ('lpfnWndProc', WNDPROC), ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int), ('hInstance', w.HINSTANCE),
                ('hIcon', w.HICON), ('hCursor', w.HANDLE), ('hbrBackground', w.HBRUSH), ('lpszMenuName', w.LPCWSTR), ('lpszClassName', w.LPCWSTR)]


class NOTIFYICONDATA(ctypes.Structure):
    _fields_ = [('cbSize', w.DWORD), ('hWnd', w.HWND), ('uID', w.UINT), ('uFlags', w.UINT), ('uCallbackMessage', w.UINT), ('hIcon', w.HICON), ('szTip', w.WCHAR * 128),
                ('dwState', w.DWORD), ('dwStateMask', w.DWORD), ('szInfo', w.WCHAR * 256), ('uVersion', w.UINT), ('szInfoTitle', w.WCHAR * 64), ('dwInfoFlags', w.DWORD),
                ('guidItem', ctypes.c_byte * 16), ('hBalloonIcon', w.HICON)]


def _declare(dll, name, result, *args):
    f = getattr(dll, name)
    f.restype, f.argtypes = result, args
    return f


GetModuleHandle = _declare(kernel32, 'GetModuleHandleW', w.HMODULE, w.LPCWSTR)
CreateMutex = _declare(kernel32, 'CreateMutexW', w.HANDLE, w.LPVOID, w.BOOL, w.LPCWSTR)
RegisterClass = _declare(user32, 'RegisterClassW', w.ATOM, ctypes.POINTER(WNDCLASS))
CreateWindowEx = _declare(user32, 'CreateWindowExW', w.HWND, w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD, *[ctypes.c_int] * 4, w.HWND, w.HMENU, w.HINSTANCE, w.LPVOID)
DefWindowProc = _declare(user32, 'DefWindowProcW', LRESULT, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
DestroyWindow = _declare(user32, 'DestroyWindow', w.BOOL, w.HWND)
FindWindow = _declare(user32, 'FindWindowW', w.HWND, w.LPCWSTR, w.LPCWSTR)
PostMessage = _declare(user32, 'PostMessageW', w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
GetMessage = _declare(user32, 'GetMessageW', ctypes.c_int, ctypes.POINTER(w.MSG), w.HWND, w.UINT, w.UINT)
DispatchMessage = _declare(user32, 'DispatchMessageW', LRESULT, ctypes.POINTER(w.MSG))
TranslateMessage = _declare(user32, 'TranslateMessage', w.BOOL, ctypes.POINTER(w.MSG))
RegisterWindowMessage = _declare(user32, 'RegisterWindowMessageW', w.UINT, w.LPCWSTR)
SetForegroundWindow = _declare(user32, 'SetForegroundWindow', w.BOOL, w.HWND)
GetCursorPos = _declare(user32, 'GetCursorPos', w.BOOL, ctypes.POINTER(w.POINT))
CreatePopupMenu = _declare(user32, 'CreatePopupMenu', w.HMENU)
AppendMenu = _declare(user32, 'AppendMenuW', w.BOOL, w.HMENU, w.UINT, ctypes.c_size_t, w.LPCWSTR)
SetMenuDefaultItem = _declare(user32, 'SetMenuDefaultItem', w.BOOL, w.HMENU, w.UINT, w.UINT)
TrackPopupMenu = _declare(user32, 'TrackPopupMenu', w.BOOL, w.HMENU, w.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.HWND, w.LPVOID)
DestroyMenu = _declare(user32, 'DestroyMenu', w.BOOL, w.HMENU)
CreateIconFromResourceEx = _declare(user32, 'CreateIconFromResourceEx', w.HICON, ctypes.c_char_p, w.DWORD, w.BOOL, w.DWORD, ctypes.c_int, ctypes.c_int, w.UINT)
MessageBox = _declare(user32, 'MessageBoxW', ctypes.c_int, w.HWND, w.LPCWSTR, w.LPCWSTR, w.UINT)
ShellNotifyIcon = _declare(shell32, 'Shell_NotifyIconW', w.BOOL, w.DWORD, ctypes.POINTER(NOTIFYICONDATA))


def single_instance(name: str) -> bool:
    """最初の1つなら True。mutex は、プロセスの終了まで持ち続ける"""
    ctypes.set_last_error(0)
    handle = CreateMutex(None, False, 'Local\\' + name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    return ctypes.get_last_error() != 183  # ERROR_ALREADY_EXISTS


def ask_open(name: str) -> bool:
    """動いているアプリに、画面を開くように頼む"""
    window = FindWindow(name, None)
    return bool(window and PostMessage(window, WM_OPEN, 0, 0))


def error_box(text: str) -> None:
    MessageBox(None, text, 'SlotServer バックアップ', 0x10)


def draw_icon(color: tuple):
    """データベース（円柱）の絵の、32×32 のアイコン"""
    n, r, g, b = 32, *color
    rows = []
    for y in range(n):
        row = b''
        for x in range(n):
            dx = (x - 15.5) / 12
            lid = lambda top: dx * dx + ((y - top) / 4) ** 2 <= 1
            inside = lid(6) or lid(25) or (abs(dx) <= 1 and 6 <= y <= 25)
            curve = 4 * max(0, 1 - dx * dx) ** 0.5
            band = any(abs(y - (top + curve)) < 0.8 for top in (6, 12.5, 19)) and abs(dx) <= 1
            row += bytes((255, 255, 255, 255) if inside and band else (b, g, r, 255) if inside else (0, 0, 0, 0))
        rows.append(row)
    head = b''.join(v.to_bytes(s, 'little') for v, s in ((40, 4), (n, 4), (n * 2, 4), (1, 2), (32, 2), (0, 4), (0, 4), (0, 4), (0, 4), (0, 4), (0, 4)))
    data = head + b''.join(reversed(rows)) + bytes(n * n // 8)  # DIB は下の行から並べ、最後に（使わない）マスクを付ける
    return CreateIconFromResourceEx(data, len(data), True, 0x00030000, 0, 0, 0)


class Tray:
    """menu()：(文字列, 実行する関数, チェック) の一覧。None は区切り線。最初の項目は、クリックでも動く"""

    def __init__(self, name: str, title: str, menu):
        self.title, self.menu, self._tasks = title, menu, queue.SimpleQueue()
        self.icons = {False: draw_icon((26, 127, 55)), True: draw_icon((207, 34, 46))}
        self.failed, self.tip = False, title
        self._proc = WNDPROC(self._message)  # 参照を持ち続けないと、回収されて落ちる
        self._restarted = RegisterWindowMessage('TaskbarCreated')
        instance = GetModuleHandle(None)
        if not RegisterClass(ctypes.byref(WNDCLASS(lpfnWndProc=self._proc, hInstance=instance, lpszClassName=name))):
            raise ctypes.WinError(ctypes.get_last_error())
        self.window = CreateWindowEx(0, name, title, 0, 0, 0, 0, 0, None, None, instance, None)
        if not self.window:
            raise ctypes.WinError(ctypes.get_last_error())
        self._add()

    def _data(self, flags: int, **values) -> NOTIFYICONDATA:
        return NOTIFYICONDATA(cbSize=ctypes.sizeof(NOTIFYICONDATA), hWnd=self.window, uID=1, uFlags=flags, uCallbackMessage=WM_ICON,
                              hIcon=self.icons[self.failed], szTip=self.tip[:127], **values)

    def _add(self) -> None:
        # サインインの直後など、タスクバーがまだ無い時は失敗する。その時は TaskbarCreated で、もう一度加える
        if ShellNotifyIcon(NIM_ADD, self._data(NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP)):
            ShellNotifyIcon(NIM_SETVERSION, self._data(0, uVersion=4))
        else:
            log.warning('トレイにアイコンを加えられませんでした（タスクバーの開始を待ちます）')

    def update(self, failed: bool, tip: str) -> None:
        def run():
            self.failed, self.tip = failed, f'{self.title}\n{tip}'
            ShellNotifyIcon(NIM_MODIFY, self._data(NIF_ICON | NIF_TIP | NIF_SHOWTIP))
        self.post(run)

    def notify(self, title: str, text: str, error: bool = False) -> None:
        self.post(lambda: ShellNotifyIcon(NIM_MODIFY, self._data(NIF_INFO, szInfoTitle=title[:63], szInfo=text[:255], dwInfoFlags=NIIF_ERROR if error else NIIF_INFO)))

    def post(self, task) -> None:
        """ほかのスレッドから、トレイのスレッドで動かす"""
        self._tasks.put(task)
        PostMessage(self.window, WM_RUN, 0, 0)

    def close(self) -> None:
        PostMessage(self.window, WM_CLOSE, 0, 0)

    def run(self) -> None:
        msg = w.MSG()
        while GetMessage(ctypes.byref(msg), None, 0, 0) > 0:
            TranslateMessage(ctypes.byref(msg))
            DispatchMessage(ctypes.byref(msg))

    def _message(self, window, message, wparam, lparam):
        try:
            if message == WM_ICON:
                event = lparam & 0xFFFF
                if event in (NIN_SELECT, NIN_KEYSELECT, NIN_BALLOONUSERCLICK):
                    self.menu()[0][1]()
                elif event == WM_CONTEXTMENU:
                    self._show_menu()
                return 0
            if message == WM_OPEN:
                self.menu()[0][1]()
                return 0
            if message == WM_RUN:
                while not self._tasks.empty():
                    self._tasks.get()()
                return 0
            if message == self._restarted:
                self._add()
                return 0
            if message == WM_DESTROY:
                ShellNotifyIcon(NIM_DELETE, self._data(0))
                user32.PostQuitMessage(0)
                return 0
        except Exception:
            log.exception('トレイの操作のエラー')
            return 0
        return DefWindowProc(window, message, wparam, lparam)

    def _show_menu(self) -> None:
        items, handle, at = self.menu(), CreatePopupMenu(), w.POINT()
        for i, item in enumerate(items, 1):
            AppendMenu(handle, 0x800 if item is None else 8 if item[2] else 0, i, None if item is None else item[0])
        SetMenuDefaultItem(handle, 1, 0)
        GetCursorPos(ctypes.byref(at))
        SetForegroundWindow(self.window)  # これが無いと、ほかの場所のクリックでメニューが閉じない
        chosen = TrackPopupMenu(handle, 0x100 | 0x80 | 0x2, at.x, at.y, 0, self.window, None)  # 選んだ番号を返す・メッセージは送らない・右ボタンでも選べる
        DestroyMenu(handle)
        if chosen:
            items[chosen - 1][1]()
