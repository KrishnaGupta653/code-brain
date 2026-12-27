# Benchmarks

Measured on 28 December 2026 with [`benchmarks/run.mjs`](../benchmarks/run.mjs). To repeat them on your own code:

```bash
npm run build
code-brain init --path /path/to/project && code-brain index --path /path/to/project
npm run benchmark -- /path/to/project
```

## How much an assistant has to read

For 100 functions per project, spread evenly rather than picked, what does it take to answer a question? The table shows the median, in tokens.

| Project | Question | code-brain | Search results | Reading the matching files |
|---|---|---|---|---|
| zod (286 files) | Who calls this function? | 215 | 366 | 68,215 |
| | What does changing it affect? | 169 | – | 56,149 |
| | Overview of the project | 7,159 | – | 789,299 (all of it) |
| ajv (106 files) | Who calls this function? | 161 | 154 | 6,427 |
| | What does changing it affect? | 511 | – | 11,274 |
| | Overview of the project | 7,196 | – | 92,543 (all of it) |
| code-brain (139 files) | Who calls this function? | 147 | 76 | 14,485 |
| | What does changing it affect? | 341 | – | 20,618 |
| | Overview of the project | 7,162 | – | 356,109 (all of it) |
| python-stdlib (93 files) | Who calls this function? | 170 | 109 | 18,900 |
| | What does changing it affect? | 201 | – | 14,275 |
| | Overview of the project | 6,848 | – | 415,428 (all of it) |
| go-net-http (123 files) | Who calls this function? | 207 | 189 | 33,560 |
| | What does changing it affect? | 87 | – | 15,380 |
| | Overview of the project | 6,797 | – | 781,612 (all of it) |

- **Search results** are the lines containing the name, as `grep` prints them.
- **Reading the matching files** is what an assistant does when those lines are not enough: opening every file that mentions the name.

What this shows, and what it doesn't:

- Compared with opening files, code-brain's answers are roughly 40 to 300 times smaller.
- **Compared with raw search results they are about the same size, and often larger.** What you get for it is the function each call is in, the exact lines, and no comments, strings or unrelated functions that happen to share the name. For a quick look at a rare name, plain search is fine.
- "What does changing it affect?" follows callers of callers. Search has no equivalent, only repeated searches.
- The overview is a summary of the most-used code, not a replacement for all of it. Dividing the two numbers would not be a fair compression ratio.

Tokens are estimated by counting every punctuation mark and about six letters per token. That is stricter on code-brain, which answers in JSON, than the usual four characters per token.

## How accurate the call graph is

Compared with the calls the TypeScript compiler resolves in the same files. Zod and Ajv were not used while developing the matching rules, so they are the better guide to what to expect.

| Project | Calls the compiler resolves | Found by code-brain | Correct | Found of all |
|---|---|---|---|---|
| zod | 1,046 | 1,090 | 88% | 92% |
| ajv | 997 | 810 | 99% | 80% |
| code-brain | 1,602 | 1,566 | 99% | 97% |

"Correct" is the share of code-brain's links the compiler agrees with; "found of all" is the share of the compiler's links that code-brain has. The usual misses are methods called on a value whose type only a compiler can work out, and functions called as template tags (`` tag`text` ``), which is why Ajv scores lower. The reference only includes functions code-brain has indexed, so real coverage is slightly lower than shown. There is no equivalent reference for the other languages. In a hand-checked sample of 52 Python and Go calls, 51 looked right.

## Speed and size

On an Apple Silicon Mac with 8 cores, without the optional Python analytics:

| Project | First index | Update after one edit | Nothing changed | Database |
|---|---|---|---|---|
| This repository, 177 files | 1.8 s | 1.5 s | 0.6 s | 12 MB |
| Python standard library, 1,804 files, 887,000 lines | 18 s | 11 s | 1.2 s | 240 MB |

`code-brain watch` keeps parsed files in memory, which brings a repeat edit on the large project down to about 8 seconds.
