CXX ?= g++
CXXFLAGS ?= -O2
FLAGS = -std=c++17 -Wall -Wextra -Wpedantic -pthread
HEADERS = stream.h encoder.h frame-file.h
COMMON = stream.cpp frame-file.cpp

rdf-nvenc: main.cpp encoder.cpp $(COMMON) $(HEADERS)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(FLAGS) main.cpp encoder.cpp $(COMMON) $(LDFLAGS) -lcurl -lavcodec -lavutil -o $@

nvenc-test: tests.cpp $(COMMON) $(HEADERS)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) $(FLAGS) -UNDEBUG tests.cpp $(COMMON) $(LDFLAGS) -lavutil -o $@

.PHONY: test clean
test: nvenc-test
	./nvenc-test

clean:
	rm -f rdf-nvenc nvenc-test
