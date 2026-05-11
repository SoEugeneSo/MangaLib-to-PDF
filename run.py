#!/usr/bin/env python3
"""
Запуск mangalib-local на Windows и macOS/Linux:
создаёт .venv при необходимости, ставит зависимости и запускает server.py.
Запуск из папки проекта: python run.py   или   python3 run.py
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV = ROOT / ".venv"
REQ = ROOT / "requirements.txt"
SERVER = ROOT / "server.py"


def venv_python() -> Path:
    if sys.platform == "win32":
        return VENV / "Scripts" / "python.exe"
    return VENV / "bin" / "python"


def venv_pip() -> Path:
    if sys.platform == "win32":
        return VENV / "Scripts" / "pip.exe"
    return VENV / "bin" / "pip"


def die(msg: str, code: int = 1) -> None:
    print(msg, file=sys.stderr)
    raise SystemExit(code)


def ensure_venv() -> Path:
    py = venv_python()
    if not VENV.is_dir():
        print("Создаю виртуальное окружение .venv …")
        r = subprocess.run(
            [sys.executable, "-m", "venv", str(VENV)],
            cwd=ROOT,
        )
        if r.returncode != 0:
            die("Не удалось создать .venv. Нужен Python 3.10+ (python.org).")
        py = venv_python()
    if not py.is_file():
        die(f"Не найден интерпретатор в venv: {py}")

    r = subprocess.run(
        [str(py), "-c", "import flask, httpx, img2pdf, PIL"],
        cwd=ROOT,
        capture_output=True,
    )
    if r.returncode != 0:
        if not REQ.is_file():
            die(f"Нет файла {REQ.name}")
        print("Устанавливаю зависимости из requirements.txt …")
        pip = venv_pip()
        if not pip.is_file():
            die(f"Не найден pip: {pip}")
        r = subprocess.run(
            [str(pip), "install", "-r", str(REQ)],
            cwd=ROOT,
        )
        if r.returncode != 0:
            die("Ошибка pip install. Проверьте интернет и права на папку.")

    return py


def main() -> None:
    os.chdir(ROOT)
    if not SERVER.is_file():
        die(f"Не найден {SERVER.name}. Запускайте скрипт из папки mangalib-local.")
    py = ensure_venv()
    print("Запуск сервера …  http://127.0.0.1:8765  (Ctrl+C — остановить)\n")
    raise SystemExit(subprocess.run([str(py), str(SERVER)], cwd=ROOT).returncode)


if __name__ == "__main__":
    main()
