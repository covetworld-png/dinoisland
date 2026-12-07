import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent

DATABASE_PATH = os.environ.get("MEMBER_ADMIN_DB", str(BASE_DIR / "members.db"))
UPLOAD_DIR = os.environ.get("MEMBER_ADMIN_UPLOAD_DIR", str(BASE_DIR / "uploads"))

# 场次签到：读取 Discord 签到 Bot 数据库
CHECKIN_DB = os.environ.get("CHECKIN_DB", "/opt/discord-checkin/data/checkins.db")
CHECKIN_GUILD_ID = os.environ.get("CHECKIN_GUILD_ID", "1438562161042653266")
SECRET_KEY = os.environ.get("MEMBER_ADMIN_SECRET_KEY", "dev-secret-key-change-me")
SESSION_COOKIE_NAME = os.environ.get("MEMBER_ADMIN_COOKIE", "member_admin_session")
SESSION_COOKIE_PATH = os.environ.get("MEMBER_ADMIN_BASE_PATH", "/")

MAX_UPLOAD_MB = 2
ALLOWED_IMAGE_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp"}

# monster_test 只读关联查询（密码仅经环境变量注入）
MONSTER_DB = {
    "host": os.environ.get("MONSTER_DB_HOST", "106.75.213.178"),
    "port": int(os.environ.get("MONSTER_DB_PORT", "13307")),
    "user": os.environ.get("MONSTER_DB_USER", "robo"),
    "password": os.environ.get("MONSTER_DB_PASSWORD", ""),
    "database": os.environ.get("MONSTER_DB_NAME", "monster_test"),
}

META = {
    "positions": ["GM", "军团长", "GS", "其他"],
    "employee_statuses": ["在职", "其他", "离职"],
    "employment_types": ["试用期", "转正"],
    "guild_statuses": ["正常运营", "临时接管", "空缺", "已解散"],
    "operation_types": ["自营团", "野生团"],
    "account_statuses": ["正常", "封禁", "下野"],
    "payment_types": ["银行账户", "MoMo 电子钱包", "ZaloPay 电子钱包", "其他"],
    "live_domains": ["直播", "游戏"],
    "genders": [{"value": "1", "label": "男"}, {"value": "2", "label": "女"}],
    "live_positions": ["主播", "陪玩", "HR", "剪辑", "直播间管理员"],
    "live_emp_types": ["全职", "兼职"],
    "live_statuses": ["在职", "离职"],
    # 银行标准名下拉（对齐 vietqr 可识别范围；统一写法，防手工复制错误）
    "banks": ["Vietcombank", "MB Bank", "BIDV", "ACB", "Vietinbank", "VIB", "Sacombank",
              "Techcombank", "VPBank", "TPBank", "Shinhan Bank", "OCB", "SCB", "Nam A Bank",
              "LPBank", "MSB", "HDBank", "Agribank", "VietABank", "VietCapital Bank", "SeABank", "其他"],
    # 薪资结构：MA 存储与源 staff_info.salary_mode 一致的数字编码（2026-09-12 用户裁定）
    # 1=纯底薪 2=纯分成-固定 3=底薪+分成 4=底薪+阶梯分成 5=计件；无「纯分成-阶梯」（源头无对应）
    "salary_modes": [{"value": "1", "label": "纯底薪"}, {"value": "2", "label": "纯分成-固定"},
                      {"value": "3", "label": "底薪+分成"}, {"value": "4", "label": "底薪+阶梯分成"},
                      {"value": "5", "label": "计件"}],
    "salary_labels": {"1": "纯底薪", "2": "纯分成-固定", "3": "底薪+分成", "4": "底薪+阶梯分成", "5": "计件"},
}

# 代码值映射（派生字段 domain_code/position_code/emp_type_code，勿手工维护）
DOMAIN_CODES = {"直播": "L", "游戏": "G"}
POSITION_CODES = {"主播": "ST", "陪玩": "PW", "HR": "HR", "剪辑": "VE", "直播间管理员": "LM",
                  "军团长": "GL", "GS": "GS", "GM": "GM"}
EMP_TYPE_CODES = {"全职": "F", "兼职": "P"}
