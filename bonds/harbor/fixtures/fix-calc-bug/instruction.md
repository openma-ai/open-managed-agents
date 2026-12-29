# Fix `calc.sh` Multiplication Bug

In the workspace directory, `calc.sh` is supposed to multiply two integer arguments (`$1` and `$2`) and print the product.
Currently it adds them instead of multiplying.

Tasks:
1. Fix `calc.sh` so `sh calc.sh 6 7` outputs `42` (and works for arbitrary integers).
2. Run `sh calc.sh 6 7 > answer.txt` so `answer.txt` contains `42`.
