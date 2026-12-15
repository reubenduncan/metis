"""Build the desktop's isolated Zotero importer on the target platform."""
from importlib.metadata import distribution
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig

source = Path(sys.argv[1])
stage = Path(sys.argv[2])
name = "metis-zotero"
mapping = source.resolve().parents[1] / "citations" / "zotero-mapping.json"
subprocess.run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--onedir", "--name", name,
                "--add-data", f"{mapping}:.", "--distpath", str(stage), "--workpath", str(stage / "importer-work"),
                "--specpath", str(stage), str(source)], check=True)

notices = stage / name / "licenses"
notices.mkdir()
python_license = next(path for location in (Path(sysconfig.get_path("stdlib")), Path(sys.base_prefix))
                      for name in ("LICENSE", "LICENSE.txt") if (path := location / name).is_file())
shutil.copyfile(python_license, notices / "Python.txt")
pyinstaller = distribution("pyinstaller")
license_file = next(path for path in pyinstaller.files if path.name == "COPYING.txt")
shutil.copyfile(pyinstaller.locate_file(license_file), notices / "PyInstaller.txt")
