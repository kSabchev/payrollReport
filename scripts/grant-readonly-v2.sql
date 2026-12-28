-- Права САМО ЗА ЧЕТЕНЕ за AI експорт v2 (наличности, ДДС групи, доставчици, плащания).
-- НЕ ПУСКАЙТЕ, преди discover-microinvest.js да потвърди, че таблиците и колоните съществуват
-- и че са нужни. Пуска се от администратор в SQL Server Management Studio, в базата на Microinvest:
--   USE [име_на_базата];
-- Всеки ред се изпълнява само ако таблицата/колоната я има. Нищо не се променя в данните.

-- Наличности по обект и партида
IF OBJECT_ID('dbo.Store') IS NOT NULL
  GRANT SELECT ON dbo.Store TO [payroll_report];

-- ДДС групи (ставки)
IF OBJECT_ID('dbo.VATGroups') IS NOT NULL
  GRANT SELECT ON dbo.VATGroups TO [payroll_report];

-- Партньори: САМО номер, код и име — без адреси, телефони, имейли, ЕИК/ЕГН и т.н.
-- (в таблицата са и клиентите; програмата чете само партньорите с доставки)
IF COL_LENGTH('dbo.Partners', 'ID') IS NOT NULL AND COL_LENGTH('dbo.Partners', 'Code') IS NOT NULL AND COL_LENGTH('dbo.Partners', 'Company') IS NOT NULL
  GRANT SELECT ON dbo.Partners (ID, Code, Company) TO [payroll_report];

-- Плащания (за паричния поток) — по желание
IF OBJECT_ID('dbo.Payments') IS NOT NULL
  GRANT SELECT ON dbo.Payments TO [payroll_report];

-- Проверка: какви права има payroll_report
SELECT OBJECT_NAME(major_id) AS table_name, COL_NAME(major_id, minor_id) AS column_name, permission_name, state_desc
FROM sys.database_permissions
WHERE grantee_principal_id = USER_ID('payroll_report')
ORDER BY table_name, column_name;
