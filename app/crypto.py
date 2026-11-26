"""敏感字段（服务器密码）对称加密，密钥落挂载卷，重打镜像不丢。"""
from cryptography.fernet import Fernet

from .settings import SECRET_PATH, ensure_dirs


def _cipher():
    ensure_dirs()
    if not SECRET_PATH.exists():
        SECRET_PATH.write_bytes(Fernet.generate_key())
        SECRET_PATH.chmod(0o600)
    return Fernet(SECRET_PATH.read_bytes())


def encrypt(text: str) -> str:
    if not text:
        return ""
    return _cipher().encrypt(text.encode()).decode()


def decrypt(text: str) -> str:
    if not text:
        return ""
    try:
        return _cipher().decrypt(text.encode()).decode()
    except Exception:
        return ""


def is_encrypted(text: str) -> bool:
    """用能否成功解密判断密文，避免依赖 'gAAAAA' 前缀导致明文漏加密。"""
    if not text:
        return False
    try:
        _cipher().decrypt(text.encode())
        return True
    except Exception:
        return False
