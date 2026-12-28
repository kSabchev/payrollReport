-- Права САМО ЗА ЧЕТЕНЕ за AI експорт v2 (наличности, ДДС групи, доставчици, плащания).
-- Пуска се от администратор в SQL Server Management Studio.
--
-- ВАЖНО: в базата на Microinvest, НЕ в master. Сменете името на базата на следващия ред, ако не е
-- CrazyPhone (или изберете базата от падащото меню горе вляво в SSMS).
USE [CrazyPhone];
GO

-- Спира, ако е пуснат в системна база (там няма таблици на Microinvest и нищо не би се дало)
IF DB_NAME() IN ('master', 'model', 'msdb', 'tempdb') OR OBJECT_ID('dbo.Operations') IS NULL
BEGIN
  RAISERROR('Грешна база: %s. Изберете базата на Microinvest (с таблица Operations) и пуснете скрипта отново.', 16, 1, DB_NAME());
  RETURN;
END;
IF USER_ID('payroll_report') IS NULL
BEGIN
  RAISERROR('В тази база няма потребител payroll_report (вижте README — първоначалната настройка).', 16, 1);
  RETURN;
END;

PRINT 'База: ' + DB_NAME();

-- Наличности по обект и партида
IF OBJECT_ID('dbo.Store') IS NOT NULL BEGIN GRANT SELECT ON dbo.Store TO [payroll_report]; PRINT 'Дадено: Store'; END
ELSE PRINT 'Няма таблица Store';

-- ДДС групи (ставки)
IF OBJECT_ID('dbo.VATGroups') IS NOT NULL BEGIN GRANT SELECT ON dbo.VATGroups TO [payroll_report]; PRINT 'Дадено: VATGroups'; END
ELSE PRINT 'Няма таблица VATGroups';

-- Партньори: САМО номер, код и име — без адреси, телефони, имейли, ЕИК/ЕГН и т.н.
-- (в таблицата са и клиентите; програмата чете само партньорите с доставки)
IF COL_LENGTH('dbo.Partners', 'ID') IS NOT NULL AND COL_LENGTH('dbo.Partners', 'Code') IS NOT NULL AND COL_LENGTH('dbo.Partners', 'Company') IS NOT NULL
BEGIN GRANT SELECT ON dbo.Partners (ID, Code, Company) TO [payroll_report]; PRINT 'Дадено: Partners (ID, Code, Company)'; END
ELSE PRINT 'Partners: няма колоните ID, Code, Company — нищо не е дадено';

-- Плащания (за паричния поток)
IF OBJECT_ID('dbo.Payments') IS NOT NULL BEGIN GRANT SELECT ON dbo.Payments TO [payroll_report]; PRINT 'Дадено: Payments'; END
ELSE PRINT 'Няма таблица Payments';

-- Проверка: какви права има payroll_report в тази база
SELECT DB_NAME() AS database_name, OBJECT_NAME(major_id) AS table_name, COL_NAME(major_id, minor_id) AS column_name,
  permission_name, state_desc
FROM sys.database_permissions
WHERE grantee_principal_id = USER_ID('payroll_report') AND class = 1
ORDER BY table_name, column_name;
