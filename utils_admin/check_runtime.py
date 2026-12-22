"""Offline startup check for the Windows launcher, including partially deleted packages."""
import importlib.util
import sys
from pathlib import Path

from fastapi import FastAPI, Request, status
from uvicorn import run
from pydantic import BaseModel
from requests import Session
from python_multipart import MultipartParser
from packaging.version import Version
from pydub import AudioSegment
from httpx import AsyncClient
from py7zr import SevenZipFile
from psutil import Process

# Run from the plugin root. Embedded Python must also see the application itself.
spec = importlib.util.find_spec("config")
if not spec or not spec.origin or Path(spec.origin).resolve() != Path("config.py").resolve():
    sys.exit(1)
