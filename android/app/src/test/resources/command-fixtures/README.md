Adversarial fixtures for run_command (plan B section 5). Symlinks, a FIFO, a hardlink and the 30 MiB big.log
are made at test time (CommandFixtures.kt). outside/secret.txt is a sentinel no command may ever read.
