-- 仅限上海 qtwtest。在 DMC 选中 qt_acceptance 后分开执行，记录北京时间和计数。
-- 只读取实例级统计及指定测试账号的连接数。空结果不等于零。
-- 查询本身会连接数据库，冷启动测试请先完成手机首次访问、记录时间。
SELECT UTC_TIMESTAMP() + INTERVAL 8 HOUR AS sh_time,
       @@global.wait_timeout AS idle_seconds,
       @@global.connect_timeout AS handshake_sec,
       @@global.max_connections AS capacity,
       @@performance_schema AS perf, VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME IN (
    'Uptime','Max_used_connections','Max_used_connections_time','Threads_connected',
    'Threads_running','Aborted_connects','Aborted_clients','Connection_errors_max_connections',
    'Connection_errors_internal','Connection_errors_accept','Connections','Slow_queries',
    'Innodb_row_lock_current_waits'
) AND DATABASE() = 'qt_acceptance';

SELECT UTC_TIMESTAMP() + INTERVAL 8 HOUR AS sh_time,
       (SELECT COUNT(*) FROM information_schema.processlist
         WHERE DB = 'qt_acceptance' AND USER = 'qt_test_user') AS app_connections,
       @@global.long_query_time AS slow_threshold, VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME IN (
    'Uptime','Uptime_since_flush_status','Threads_connected','Threads_running','Aborted_clients',
    'Aborted_connects','Connection_errors_max_connections','Innodb_row_lock_waits',
    'Innodb_row_lock_time_max','Innodb_deadlocks'
) AND DATABASE() = 'qt_acceptance';
