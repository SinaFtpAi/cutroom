# Task file shape (every task in tasks/P<N>.md uses exactly these fields)

### <task-id> <title>
- **Lane:** A|B|C|D|E   **Deps:** <task ids or none>   **Features:** F-xx   **Size:** S|M|L (L = split it)
- **Read:** files and sections the worker must read (plan files, Studio sources by absolute path under
  `$STUDIO=/home/sina/projects/studio`, kit skills)
- **Files:** every file the task may create or change (nothing else)
- **Do:** numbered steps; exact names, types and behaviour; decisions already made
- **Tests:** the failing tests to write first (names and what each asserts); kinds: unit, property, contract, golden, real
- **Commands:** the exact commands whose output the report must paste
- **Done when:** observable conditions, all must hold
- **Not:** what is out of scope or must not be touched
