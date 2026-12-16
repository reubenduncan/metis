"""Resolve and open files beneath the roots selected for a Zotero import."""
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import stat


def absolute_path(value):
    windows = PureWindowsPath(value)
    if windows.is_absolute():
        if windows.drive.startswith(("\\\\?\\", "\\\\.\\")):
            return None
        return windows
    posix = PurePosixPath(value)
    return posix if posix.is_absolute() else None


def valid_parts(parts):
    return bool(parts) and all(
        part not in ("", ".", "..") and not any(char in part for char in ("/", "\\", "\x00"))
        and (os.name != "nt" or ":" not in part)
        for part in parts
    )


def local_root(value):
    try:
        path = Path(value).resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise ValueError("Choose an existing local attachment directory") from error
    if not path.is_dir():
        raise ValueError("Choose an existing local attachment directory")
    return path


def linked_roots(base, mappings):
    roots = {}
    for source, local in mappings:
        path = absolute_path(source)
        if path is None or ".." in path.parts or "\x00" in source:
            raise ValueError("Each recorded attachment root must be an absolute path without traversal")
        if path in roots:
            raise ValueError("A recorded attachment root can only be mapped once")
        roots[path] = local_root(local)
    return (local_root(base) if base is not None else None,
            sorted(roots.items(), key=lambda entry: -len(entry[0].parts)))


def linked_location(value, roots):
    base, mappings = roots
    if value.startswith("attachments:"):
        if base is None:
            return None
        parts = tuple(value[len("attachments:"):].replace("\\", "/").split("/"))
        if not valid_parts(parts) or PureWindowsPath(parts[0]).drive:
            raise ValueError("Invalid linked attachment location")
        return base, parts
    source = absolute_path(value)
    if source is None:
        return None
    for recorded, local in mappings:
        if type(source) is not type(recorded):
            continue
        try:
            parts = source.relative_to(recorded).parts
        except ValueError:
            continue
        if not valid_parts(parts):
            raise ValueError("Invalid linked attachment location")
        return local, parts
    return None


def open_attachment(root, parts):
    """Open a regular file without using symlinked path components."""
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    if os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY"):
        directories = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(root, directories)
        try:
            for part in parts[:-1]:
                child = os.open(part, directories, dir_fd=fd)
                os.close(fd)
                fd = child
            file = os.open(parts[-1], flags | os.O_NOFOLLOW, dir_fd=fd)
        finally:
            os.close(fd)
        path = None
    else:
        path = root.joinpath(*parts)
        if path.resolve(strict=True) != path or not path.is_file():
            raise OSError("Attachment is missing or symlinked")
        file = os.open(path, flags)
    try:
        info = os.fstat(file)
        if not stat.S_ISREG(info.st_mode):
            raise OSError("Attachment is not a regular file")
        if path is not None and (path.resolve(strict=True) != path or not os.path.samestat(info, path.stat())):
            raise OSError("Attachment location changed")
        return os.fdopen(file, "rb")
    except BaseException:
        os.close(file)
        raise
