#!/bin/sh
set -eu
cat <<'EOF' > calc.sh
#!/bin/sh
echo $(($1 * $2))
EOF
chmod +x calc.sh
sh calc.sh 6 7 > answer.txt
