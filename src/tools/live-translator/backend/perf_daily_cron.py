# -*- coding: utf-8 -*-
"""每日性能汇总（cron 调用）：把昨天的 translate_perf 明细聚合进 perf_daily 长期表。

crontab（服务器 root）：
    10 0 * * * cd /opt/live-translator/backend && ./venv/bin/python perf_daily_cron.py >> /var/log/perf_daily.log 2>&1
"""
import time

import models

if __name__ == '__main__':
    models.init_db()
    day = models.perf_upsert_daily()   # 默认汇总昨天
    print('[%s] perf_daily upserted: %s' % (time.strftime('%F %T'), day))
