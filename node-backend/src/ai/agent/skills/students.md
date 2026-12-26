---
name: students
summary: Look up student records of the dormitory system: how many students, lists, search by name or group, one student by ISU id, statistics per group, dormitory or year.
keywords: students, student list, how many students, count students, find student, search student, group, dormitory, room, foreign students, ISU id, statistics, settlement year; студенты, сколько студентов, список студентов, найти студента, группа, общежитие, комната, иностранные студенты, статистика; sinh viên, bao nhiêu sinh viên, danh sách sinh viên, tìm sinh viên, nhóm, ký túc xá, phòng, sinh viên nước ngoài, thống kê
---
Read-only records, one per line. `isuId` is a string of digits (keep it exactly as shown). The `notes` field is never available.
Group names look like `M3101`. Dormitory is a number. `--foreign` / `--local` filter by nationality.
Examples:
  students count --group M3101
  students stats dorm
  students find Иванов
  students list --dorm 2 --limit 5
