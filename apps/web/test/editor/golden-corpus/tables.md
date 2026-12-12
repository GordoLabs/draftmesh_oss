# Table shapes

A pretty-aligned table, the shape most hand-written docs use.

| Requirement             | Owner | Status  |
| :---------------------- | :---: | ------: |
| Export keeps the record | Raj   | Yes     |
| Guest links expire      | Ana   | No      |
| Tables can be redlined  | Raj   | Yes     |

A ragged table stays an island: its last row has one cell too few.

| A | B | C |
| - | - | - |
| 1 | 2 |

A table without edge pipes, and one with raw HTML in a cell (an island).

Key | Value
--- | -----
`a\|b` | **bold** and *italic*
[link](https://example.test) | ![alt](img.png)

| Note | Detail |
| ---- | ------ |
| one  | two<br>lines |

  | Indented | Table |
  | -------- | ----- |
  | 日本語    | 😀 emoji |

| Commented | Table |
| --------- | ----- |
| x         | y     |
<!-- @draftmesh{"type":"comment","id":"c-golden-table-1","author":"Raj","timestamp":"2026-10-25T00:00:00.000Z","anchor":"| x         | y     |","status":"open","payload":{"text":"A marker line right after a table."}} -->

Closing paragraph.
