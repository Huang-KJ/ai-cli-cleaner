//go:build linux

// linux-helper：Linux 版 claim 與 FreeDesktop 垃圾桶輔助程式。
package main

import (
	"fmt"
	"os"
)

func usage() {
	fmt.Fprintln(os.Stderr, "usage: linux-helper claims | linux-helper trash PATH... | linux-helper version")
	os.Exit(2)
}

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	switch os.Args[1] {
	case "claims":
		if len(os.Args) != 2 {
			usage()
		}
		os.Exit(runClaims())
	case "trash":
		if len(os.Args) < 3 {
			usage()
		}
		if err := runTrash(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "version":
		if len(os.Args) != 2 {
			usage()
		}
		fmt.Println(`{"formatVersion":1}`)
	default:
		usage()
	}
}
