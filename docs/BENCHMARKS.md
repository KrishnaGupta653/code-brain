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
| zod (286 files) | Who calls this function? | 82 | 366 | 68,215 |
| | What does changing it affect? | 50 | – | 55,889 |
| | Overview of the project | 7,359 | – | 789,299 (all of it) |
| ajv (106 files) | Who calls this function? | 52 | 124 | 6,298 |
| | What does changing it affect? | 180 | – | 14,677 |
| | Overview of the project | 7,454 | – | 92,543 (all of it) |
| code-brain (139 files) | Who calls this function? | 53 | 88 | 8,359 |
| | What does changing it affect? | 112 | – | 21,517 |
| | Overview of the project | 7,417 | – | 356,109 (all of it) |
| python-stdlib (93 files) | Who calls this function? | 71 | 140 | 19,951 |
| | What does changing it affect? | 81 | – | 15,423 |
| | Overview of the project | 7,006 | – | 415,428 (all of it) |
| go-net-http (123 files) | Who calls this function? | 67 | 198 | 39,075 |
| | What does changing it affect? | 125 | – | 20,110 |
| | Overview of the project | 6,856 | – | 781,612 (all of it) |

- **Search results** are the lines containing the name, as `grep` prints them.
- **Reading the matching files** is what an assistant does when those lines are not enough: opening every file that mentions the name.

What this shows, and what it doesn't:

- Compared with opening files, code-brain's answers are roughly 120 to 830 times smaller.
- Compared with raw search results they are usually shorter: for 99 of 100 functions in Zod, 95 in Ajv, 75 in this repository, 79 in the Python code and all 100 in the Go code. They also name the function each call is in, and leave out comments, strings and unrelated functions that share the name. For a quick look at a rare name, plain search is just as good.
- "What does changing it affect?" follows callers of callers. Search has no equivalent, only repeated searches.
- The overview is a summary of the most-used code, not a replacement for all of it. Dividing the two numbers would not be a fair compression ratio.

Tokens are estimated by counting every punctuation mark and about six letters per token.

## How accurate the call graph is

Compared with the calls the TypeScript compiler resolves in the same files:

| Project | Calls the compiler resolves | Found by code-brain | Correct | Found of all |
|---|---|---|---|---|
| zod | 1,115 | 1,053 | 96% | 91% |
| ajv | 1,033 | 1,016 | 100% | 98% |
| code-brain | 1,602 | 1,599 | 99% | 99% |

"Correct" is the share of code-brain's links the compiler agrees with; "found of all" is the share of the compiler's links that code-brain has. The reference only includes functions code-brain has indexed, so real coverage is slightly lower than shown.

The matching rules were improved by studying mistakes in these three projects and in Go's `net/http`, so those scores flatter it. Code that was not looked at while doing so is the better guide. It was checked with a separate script against the TypeScript and Go compilers:

| Code not used for tuning | Calls checked | Correct | Found of all |
|---|---|---|---|
| Go: `crypto/tls`, `encoding/xml`, `database/sql`, `archive/zip`, `go/types` | 3,520 | 99% | 93% |
| TypeScript: json-schema-ref-parser | 187 | 99% | 99% |

The usual misses are methods called on a value whose type is not written down nearby.

**Languages without written types are less certain.** There is no compiler to compare Python with, so two random samples from its standard library were checked by hand. Of 30 calls of any kind, 29 looked right. Of 30 calls through an attribute, such as `self.loop.stop()`, 25 did: when nothing says what the attribute is, code-brain goes by the method's name if only one class has it. Other languages have not been measured.

## Speed and size

On an Apple Silicon Mac with 8 cores, without the optional Python analytics:

| Project | First index | Update after one edit | Nothing changed | Database |
|---|---|---|---|---|
| This repository, 177 files | 1.8 s | 1.5 s | 0.6 s | 12 MB |
| Python standard library, 1,804 files, 887,000 lines | 18 s | 11 s | 1.2 s | 240 MB |

`code-brain watch` keeps parsed files in memory, which brings a repeat edit on the large project down to about 8 seconds.
